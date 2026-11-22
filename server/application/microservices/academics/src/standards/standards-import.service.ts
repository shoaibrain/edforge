import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  LEARNING_STANDARD_IMPORT_MAX_ROWS,
  learningStandardImportRowSchema,
  type LearningStandardImportDto,
  type LearningStandardImportResponseDto,
  type LearningStandardImportRowDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import { ContentStandardsService } from './content-standards.service';
import { learningStandardId, LearningStandardsService, MAX_STANDARD_DEPTH, type LearningStandardEntity } from './learning-standards.service';
import { csvRows } from './csv-rows';
import { assertStandardsOn, type TransactItem } from './standards-common';

type ImportError = LearningStandardImportResponseDto['errors'][number];
type Planned = { row: number; next: LearningStandardEntity; existing?: LearningStandardEntity; outcome: 'created' | 'updated' | 'unchanged' };

/** Writes per transaction, leaving room for the chunk's audit row. */
const CHUNK = 50;
const COMPARED = ['description', 'academicSubjectDescriptor', 'gradeLevels', 'parentLearningStandardId', 'learningStandardCategory'] as const;

/**
 * ACAD-8.B03 (#1255.3) — imports a framework's standards into one
 * ContentStandard from JSON rows or a CSV file. A standard's id comes from
 * the framework and its code, so a re-import updates the same rows: an
 * identical row is left alone, a changed one is rewritten against the version
 * read, a new one is created. Parents are named by code, in the file or
 * already in the framework, and the resulting hierarchy must have no cycle.
 * The whole file is checked first; one bad row and nothing is written. Each
 * chunk of writes commits with its audit row, and the framework records the
 * import (`lastImport.importVersion`). Standards the file leaves out are kept.
 * A dry run is allowed while `acadStandards` is off.
 */
@Injectable()
export class StandardsImportService {
  private readonly logger = new Logger(StandardsImportService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly audit: AcademicAuditService,
    private readonly contentStandards: ContentStandardsService,
    private readonly learningStandards: LearningStandardsService,
  ) {}

  async import(schoolId: string, contentStandardId: string, dto: LearningStandardImportDto, context: RequestContext): Promise<LearningStandardImportResponseDto> {
    const dryRun = dto.dryRun === true;
    if (!dryRun) await assertStandardsOn(context.tenantId);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const framework = await this.contentStandards.load(client, schoolId, contentStandardId, context, true);
    const { rows, errors } = dto.format === 'csv' ? parseCsv(dto.csv ?? '') : { rows: dto.standards ?? [], errors: [] as ImportError[] };
    const existing = (await this.learningStandards.all(client, schoolId, context)).filter((s) => s.contentStandardId === contentStandardId);
    const plan = errors.length ? [] : this.plan(schoolId, contentStandardId, rows, existing, context, errors);
    const count = (o: Planned['outcome']) => plan.filter((p) => p.outcome === o).length;
    const inFile = new Set(plan.map((p) => p.next.learningStandardId));
    const response: LearningStandardImportResponseDto = {
      contentStandardId,
      dryRun,
      importVersion: (framework.lastImport?.importVersion ?? 0) + 1,
      rows: rows.length,
      created: count('created'),
      updated: count('updated'),
      unchanged: count('unchanged'),
      notInFile: existing.filter((s) => !inFile.has(s.learningStandardId)).length,
      items: plan.map((p) => ({ learningStandardItemCode: p.next.learningStandardItemCode, learningStandardId: p.next.learningStandardId, outcome: p.outcome })),
      errors,
    };
    if (dryRun) return response;
    if (errors.length) {
      throw new BadRequestException({ code: 'LEARNING_STANDARD_IMPORT_INVALID', message: 'The file has rows that cannot be imported; nothing was written', meta: { errors: errors.slice(0, 100), errorCount: errors.length } });
    }
    await this.apply(client, schoolId, framework.entityKey, framework.version, contentStandardId, plan, response, context, sourceHash(rows));
    this.logger.log(`standards import: schoolId=${schoolId} contentStandardId=${contentStandardId} rows=${rows.length} created=${response.created} updated=${response.updated} unchanged=${response.unchanged}`);
    return response;
  }

  private plan(schoolId: string, contentStandardId: string, rows: LearningStandardImportRowDto[], existing: LearningStandardEntity[], context: RequestContext, errors: ImportError[]): Planned[] {
    const byId = new Map(existing.map((s) => [s.learningStandardId, s]));
    const seen = new Map<string, number>();
    const now = new Date().toISOString();
    const planned: Planned[] = [];
    rows.forEach((r, i) => {
      const row = i + 1;
      const id = learningStandardId(contentStandardId, r.learningStandardItemCode);
      if (seen.has(id)) {
        errors.push({ row, code: 'duplicate_code', field: 'learningStandardItemCode', message: `Code ${r.learningStandardItemCode} is also on row ${seen.get(id)}` });
        return;
      }
      seen.set(id, row);
      const parentId = r.parentLearningStandardItemCode ? learningStandardId(contentStandardId, r.parentLearningStandardItemCode) : undefined;
      const prior = byId.get(id);
      const next: LearningStandardEntity = {
        tenantId: context.tenantId,
        entityKey: EntityKeyBuilder.learningStandard(schoolId, id),
        entityType: 'LEARNING_STANDARD',
        learningStandardId: id,
        contentStandardId,
        schoolId,
        learningStandardItemCode: prior?.learningStandardItemCode ?? r.learningStandardItemCode,
        description: r.description,
        ...(r.academicSubjectDescriptor && { academicSubjectDescriptor: r.academicSubjectDescriptor }),
        gradeLevels: r.gradeLevels ?? [],
        ...(parentId && { parentLearningStandardId: parentId }),
        ...(r.learningStandardCategory && { learningStandardCategory: r.learningStandardCategory }),
        createdAt: prior?.createdAt ?? now,
        createdBy: prior?.createdBy ?? context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: (prior?.version ?? 0) + 1,
      };
      const outcome = !prior ? 'created' : COMPARED.every((f) => JSON.stringify(prior[f] ?? null) === JSON.stringify(next[f] ?? null)) ? 'unchanged' : 'updated';
      planned.push({ row, next: outcome === 'unchanged' ? prior! : next, existing: prior, outcome });
    });
    const parentOf = new Map<string, string | undefined>(existing.map((s) => [s.learningStandardId, s.parentLearningStandardId]));
    for (const p of planned) parentOf.set(p.next.learningStandardId, p.next.parentLearningStandardId);
    for (const p of planned) {
      const parent = p.next.parentLearningStandardId;
      if (!parent) continue;
      if (!parentOf.has(parent)) {
        errors.push({ row: p.row, code: 'parent_not_found', field: 'parentLearningStandardItemCode', message: `No standard with the parent code in this file or the framework` });
        continue;
      }
      let cursor: string | undefined = parent;
      for (let depth = 0; cursor; depth++) {
        if (cursor === p.next.learningStandardId || depth >= MAX_STANDARD_DEPTH) {
          errors.push({ row: p.row, code: 'parent_cycle', field: 'parentLearningStandardItemCode', message: 'The parents of this standard lead back to it' });
          break;
        }
        cursor = parentOf.get(cursor);
      }
    }
    return planned;
  }

  private async apply(
    client: DynamoDBDocumentClient,
    schoolId: string,
    frameworkKey: string,
    frameworkVersion: number,
    contentStandardId: string,
    plan: Planned[],
    response: LearningStandardImportResponseDto,
    context: RequestContext,
    hash: string,
  ): Promise<void> {
    const table = this.dynamoDBClient.getTableName();
    const writes = plan.filter((p) => p.outcome !== 'unchanged');
    for (let i = 0; i < writes.length; i += CHUNK) {
      const chunk = writes.slice(i, i + CHUNK);
      const items: TransactItem[] = chunk.map((p) => p.existing
        ? { Put: { TableName: table, Item: p.next, ConditionExpression: '#version = :v', ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':v': p.existing.version } } }
        : { Put: { TableName: table, Item: p.next, ConditionExpression: 'attribute_not_exists(entityKey)' } });
      await this.commit(client, context, items, {
        schoolId,
        action: 'LEARNING_STANDARDS_IMPORTED',
        target: { type: 'ContentStandard', id: contentStandardId },
        after: {
          importVersion: response.importVersion,
          created: chunk.filter((p) => p.outcome === 'created').map((p) => p.next.learningStandardItemCode),
          updated: chunk.filter((p) => p.outcome === 'updated').map((p) => p.next.learningStandardItemCode),
        },
      }, contentStandardId);
    }
    const lastImport = {
      importVersion: response.importVersion,
      importedAt: new Date().toISOString(),
      importedBy: context.userId,
      rows: response.rows,
      created: response.created,
      updated: response.updated,
      unchanged: response.unchanged,
    };
    await this.commit(client, context, [{
      Update: {
        TableName: table,
        Key: { tenantId: context.tenantId, entityKey: frameworkKey },
        UpdateExpression: 'SET lastImport = :li, updatedAt = :now, updatedBy = :by, #version = #version + :one',
        ConditionExpression: '#version = :v',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':li': lastImport, ':now': lastImport.importedAt, ':by': context.userId, ':one': 1, ':v': frameworkVersion },
      },
    }], {
      schoolId,
      action: 'CONTENT_STANDARD_IMPORTED',
      target: { type: 'ContentStandard', id: contentStandardId },
      after: { ...lastImport, sourceHash: hash },
    }, contentStandardId);
  }

  private async commit(client: DynamoDBDocumentClient, context: RequestContext, items: TransactItem[], event: Parameters<AcademicAuditService['commit']>[3][number], contentStandardId: string): Promise<void> {
    try {
      await this.audit.commit(client, context, items, [event]);
    } catch (error) {
      if ((error as { name?: string }).name === 'TransactionCanceledException') {
        throw new ConflictException({ code: 'LEARNING_STANDARD_IMPORT_CONFLICT', message: 'The framework changed during the import; import the file again (rows already written are kept)', meta: { contentStandardId } });
      }
      throw error;
    }
  }
}

const HEADER_ALIASES: Record<string, keyof LearningStandardImportRowDto> = {
  learningstandarditemcode: 'learningStandardItemCode', code: 'learningStandardItemCode',
  description: 'description', text: 'description',
  academicsubjectdescriptor: 'academicSubjectDescriptor', subject: 'academicSubjectDescriptor',
  gradelevels: 'gradeLevels', grades: 'gradeLevels',
  parentlearningstandarditemcode: 'parentLearningStandardItemCode', parentcode: 'parentLearningStandardItemCode',
  learningstandardcategory: 'learningStandardCategory', category: 'learningStandardCategory',
};

function parseCsv(text: string): { rows: LearningStandardImportRowDto[]; errors: ImportError[] } {
  const table = csvRows(text);
  if (!table || table.length === 0) return { rows: [], errors: [{ row: 0, code: 'csv_unreadable', message: 'The file is empty or a quoted field is never closed' }] };
  const header = table[0].map((h) => HEADER_ALIASES[h.trim().toLowerCase().replace(/[\s_-]/g, '')]);
  if (!header.includes('learningStandardItemCode') || !header.includes('description')) {
    return { rows: [], errors: [{ row: 0, code: 'csv_unreadable', message: 'The header needs learningStandardItemCode (or code) and description (or text)' }] };
  }
  const body = table.slice(1);
  if (body.length > LEARNING_STANDARD_IMPORT_MAX_ROWS) {
    return { rows: [], errors: [{ row: 0, code: 'too_many_rows', message: `Up to ${LEARNING_STANDARD_IMPORT_MAX_ROWS} standards per import` }] };
  }
  const rows: LearningStandardImportRowDto[] = [];
  const errors: ImportError[] = [];
  body.forEach((cells, i) => {
    const raw: Record<string, unknown> = {};
    header.forEach((field, c) => {
      const v = (cells[c] ?? '').trim();
      if (!field || v === '') return;
      raw[field] = field === 'gradeLevels' ? v.split(/[;|]/).map((g) => g.trim()).filter(Boolean) : field === 'learningStandardCategory' ? v.toLowerCase() : v;
    });
    const parsed = learningStandardImportRowSchema.safeParse(raw);
    if (parsed.success) rows.push(parsed.data);
    else {
      const issue = parsed.error.issues[0];
      errors.push({ row: i + 1, code: 'invalid_row', field: issue.path.join('.') || undefined, message: issue.message });
    }
  });
  return { rows, errors };
}

function sourceHash(rows: LearningStandardImportRowDto[]): string {
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16);
}
