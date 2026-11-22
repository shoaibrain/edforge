import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import type {
  CreateLearningStandardDto,
  LearningStandardCategory,
  LearningStandardListDto,
  LearningStandardResponseDto,
  LearningStandardsQueryDto,
  UpdateLearningStandardDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import { ContentStandardsService } from './content-standards.service';
import { assertStandardsOn, normalise, standardId, versionedUpdate } from './standards-common';

export interface LearningStandardEntity extends BaseEntity {
  entityType: 'LEARNING_STANDARD';
  learningStandardId: string;
  contentStandardId: string;
  schoolId: string;
  learningStandardItemCode: string;
  description: string;
  academicSubjectDescriptor?: string;
  gradeLevels: string[];
  parentLearningStandardId?: string;
  learningStandardCategory?: LearningStandardCategory;
}

/** Deeper than any framework's hierarchy; a longer chain is a cycle or corrupt data. */
export const MAX_STANDARD_DEPTH = 12;

export function learningStandardId(contentStandardId: string, code: string): string {
  return standardId(contentStandardId, code);
}

/** The school's standards with these ids; the ones it does not hold are `missing`. */
export async function resolveLearningStandards(
  dynamoDBClient: DynamoDBClientService,
  client: DynamoDBDocumentClient,
  schoolId: string,
  ids: string[],
  context: RequestContext,
): Promise<{ found: LearningStandardEntity[]; missing: string[] }> {
  const unique = [...new Set(ids)];
  const found = await dynamoDBClient.batchGetItems<LearningStandardEntity>(client, unique.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.learningStandard(schoolId, id) })));
  const held = new Set(found.map((s) => s.learningStandardId));
  return { found, missing: unique.filter((id) => !held.has(id)) };
}

export function learningStandardDto(e: LearningStandardEntity): LearningStandardResponseDto {
  return {
    learningStandardId: e.learningStandardId,
    contentStandardId: e.contentStandardId,
    schoolId: e.schoolId,
    learningStandardItemCode: e.learningStandardItemCode,
    description: e.description,
    ...(e.academicSubjectDescriptor && { academicSubjectDescriptor: e.academicSubjectDescriptor }),
    gradeLevels: e.gradeLevels ?? [],
    ...(e.parentLearningStandardId && { parentLearningStandardId: e.parentLearningStandardId }),
    ...(e.learningStandardCategory && { learningStandardCategory: e.learningStandardCategory }),
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
    updatedBy: e.updatedBy,
  };
}

/**
 * ACAD-8.B02 (#1255.2) — LearningStandards (Ed-Fi) in a school's
 * ContentStandards: code, description, academic subject, the school's grade
 * labels and a parent in the same framework. The id comes from the framework
 * and the code, so a code exists once per framework (and a re-import lands
 * on the same row, ACAD-8.B03). A parent must be in the same framework and
 * may not be the standard itself or one of its descendants.
 */
@Injectable()
export class LearningStandardsService {
  private readonly logger = new Logger(LearningStandardsService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly audit: AcademicAuditService,
    private readonly contentStandards: ContentStandardsService,
  ) {}

  /** Every standard of the school, every page. */
  async all(client: DynamoDBDocumentClient, schoolId: string, context: RequestContext): Promise<LearningStandardEntity[]> {
    return queryEveryPage<LearningStandardEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.query<LearningStandardEntity>(client, context.tenantId, EntityKeyBuilder.learningStandardPrefix(schoolId), undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
  }

  async list(query: LearningStandardsQueryDto, context: RequestContext): Promise<LearningStandardListDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const grade = query.gradeLevel && normalise(query.gradeLevel);
    const subject = query.academicSubjectDescriptor && normalise(query.academicSubjectDescriptor);
    const rows = (await this.all(client, query.schoolId, context)).filter((s) =>
      (!query.contentStandardId || s.contentStandardId === query.contentStandardId)
      && (!query.parentLearningStandardId || s.parentLearningStandardId === query.parentLearningStandardId)
      && (!grade || (s.gradeLevels ?? []).some((g) => normalise(g) === grade))
      && (!subject || (s.academicSubjectDescriptor !== undefined && normalise(s.academicSubjectDescriptor) === subject)));
    return { items: rows.sort((a, b) => a.learningStandardItemCode.localeCompare(b.learningStandardItemCode, undefined, { numeric: true })).map(learningStandardDto) };
  }

  async get(schoolId: string, id: string, context: RequestContext): Promise<LearningStandardResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    return learningStandardDto(await this.load(client, schoolId, id, context));
  }

  async load(client: DynamoDBDocumentClient, schoolId: string, id: string, context: RequestContext, consistent = false): Promise<LearningStandardEntity> {
    const row = await this.dynamoDBClient.getItem<LearningStandardEntity>(client, context.tenantId, EntityKeyBuilder.learningStandard(schoolId, id), consistent);
    if (!row) throw new NotFoundException({ code: 'LEARNING_STANDARD_NOT_FOUND', message: 'No such learning standard at this school', meta: { learningStandardId: id } });
    return row;
  }

  async resolve(client: DynamoDBDocumentClient, schoolId: string, ids: string[], context: RequestContext): Promise<{ found: LearningStandardEntity[]; missing: string[] }> {
    return resolveLearningStandards(this.dynamoDBClient, client, schoolId, ids, context);
  }

  async create(schoolId: string, dto: CreateLearningStandardDto, context: RequestContext): Promise<LearningStandardResponseDto> {
    await assertStandardsOn(context.tenantId);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    await this.contentStandards.load(client, schoolId, dto.contentStandardId, context);
    const id = learningStandardId(dto.contentStandardId, dto.learningStandardItemCode);
    if (dto.parentLearningStandardId) await this.checkParent(client, schoolId, id, dto.contentStandardId, dto.parentLearningStandardId, context);
    const now = new Date().toISOString();
    const entity: LearningStandardEntity = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.learningStandard(schoolId, id),
      entityType: 'LEARNING_STANDARD',
      learningStandardId: id,
      contentStandardId: dto.contentStandardId,
      schoolId,
      learningStandardItemCode: dto.learningStandardItemCode,
      description: dto.description,
      ...(dto.academicSubjectDescriptor && { academicSubjectDescriptor: dto.academicSubjectDescriptor }),
      gradeLevels: dto.gradeLevels ?? [],
      ...(dto.parentLearningStandardId && { parentLearningStandardId: dto.parentLearningStandardId }),
      ...(dto.learningStandardCategory && { learningStandardCategory: dto.learningStandardCategory }),
      createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1,
    };
    try {
      await this.audit.commit(client, context, [
        { Put: { TableName: this.dynamoDBClient.getTableName(), Item: entity, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      ], [{
        schoolId,
        action: 'LEARNING_STANDARD_CREATED',
        target: { type: 'LearningStandard', id },
        after: { contentStandardId: dto.contentStandardId, learningStandardItemCode: dto.learningStandardItemCode },
      }]);
    } catch (error) {
      if ((error as { name?: string }).name === 'TransactionCanceledException') {
        throw new ConflictException({ code: 'LEARNING_STANDARD_CODE_TAKEN', message: 'This framework already has a standard with this code', meta: { learningStandardId: id } });
      }
      throw error;
    }
    this.logger.log(`learning standard created: schoolId=${schoolId} learningStandardId=${id}`);
    return learningStandardDto(entity);
  }

  async update(schoolId: string, id: string, dto: UpdateLearningStandardDto, context: RequestContext): Promise<LearningStandardResponseDto> {
    await assertStandardsOn(context.tenantId);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const current = await this.load(client, schoolId, id, context, true);
    if (dto.parentLearningStandardId) await this.checkParent(client, schoolId, id, current.contentStandardId, dto.parentLearningStandardId, context);
    const fields = Object.keys(dto).filter((f) => (dto as Record<string, unknown>)[f] !== undefined).sort();
    const next = { ...current } as Record<string, unknown>;
    for (const f of fields) {
      const value = (dto as Record<string, unknown>)[f];
      if (value === null) delete next[f];
      else next[f] = value;
    }
    const pick = (o: Record<string, unknown>) => Object.fromEntries(fields.map((f) => [f, o[f] ?? null]));
    const now = new Date().toISOString();
    try {
      await this.audit.commit(client, context, [
        versionedUpdate(this.dynamoDBClient.getTableName(), { tenantId: context.tenantId, entityKey: current.entityKey }, dto, current.version, context, now),
      ], [{
        schoolId,
        action: 'LEARNING_STANDARD_UPDATED',
        target: { type: 'LearningStandard', id },
        before: pick(current as unknown as Record<string, unknown>),
        after: pick(next),
      }]);
    } catch (error) {
      if ((error as { name?: string }).name === 'TransactionCanceledException') {
        throw new ConflictException({ code: 'LEARNING_STANDARD_CHANGED', message: 'The learning standard changed meanwhile; read it again and retry', meta: { learningStandardId: id } });
      }
      throw error;
    }
    return learningStandardDto({ ...(next as unknown as LearningStandardEntity), updatedAt: now, updatedBy: context.userId, version: current.version + 1 });
  }

  /** The parent is in the same framework and is not `id` or below it. */
  private async checkParent(client: DynamoDBDocumentClient, schoolId: string, id: string, contentStandardId: string, parentId: string, context: RequestContext): Promise<void> {
    let cursor: string | undefined = parentId;
    for (let depth = 0; cursor; depth++) {
      if (cursor === id || depth >= MAX_STANDARD_DEPTH) {
        throw new BadRequestException({ code: 'LEARNING_STANDARD_PARENT_CYCLE', message: 'A standard cannot sit under itself or one of its own descendants', meta: { learningStandardId: id, parentLearningStandardId: parentId } });
      }
      const row = await this.dynamoDBClient.getItem<LearningStandardEntity>(client, context.tenantId, EntityKeyBuilder.learningStandard(schoolId, cursor));
      if (!row || row.contentStandardId !== contentStandardId) {
        throw new BadRequestException({ code: 'LEARNING_STANDARD_PARENT_INVALID', message: 'The parent must be a standard of the same framework at this school', meta: { parentLearningStandardId: cursor } });
      }
      cursor = row.parentLearningStandardId;
    }
  }
}
