import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import type {
  ContentStandardListDto,
  ContentStandardResponseDto,
  CreateContentStandardDto,
  UpdateContentStandardDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import { assertStandardsOn, standardId, versionedUpdate } from './standards-common';

export interface ContentStandardEntity extends BaseEntity {
  entityType: 'CONTENT_STANDARD';
  contentStandardId: string;
  schoolId: string;
  title: string;
  version: number;
  frameworkVersion: string;
  publisher?: string;
  publicationYear?: number;
  beginDate?: string;
  endDate?: string;
  lastImport?: ContentStandardResponseDto['lastImport'];
}

export function contentStandardDto(e: ContentStandardEntity): ContentStandardResponseDto {
  return {
    contentStandardId: e.contentStandardId,
    schoolId: e.schoolId,
    title: e.title,
    version: e.frameworkVersion,
    ...(e.publisher && { publisher: e.publisher }),
    ...(e.publicationYear !== undefined && { publicationYear: e.publicationYear }),
    ...(e.beginDate && { beginDate: e.beginDate }),
    ...(e.endDate && { endDate: e.endDate }),
    ...(e.lastImport && { lastImport: e.lastImport }),
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
    updatedBy: e.updatedBy,
  };
}

/**
 * ACAD-8.B01 (#1255.1) — a school's ContentStandards (Ed-Fi): a framework
 * by title and version, with its publisher and effective dates. The id comes
 * from the school, title and version, so a framework version exists once; a
 * new version is a new ContentStandard. Writes are audited (ADR-07) and stay
 * off until `acadStandards` is on.
 */
@Injectable()
export class ContentStandardsService {
  private readonly logger = new Logger(ContentStandardsService.name);

  constructor(private readonly dynamoDBClient: DynamoDBClientService, private readonly audit: AcademicAuditService) {}

  async list(schoolId: string, context: RequestContext): Promise<ContentStandardListDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rows = await queryEveryPage<ContentStandardEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.query<ContentStandardEntity>(client, context.tenantId, EntityKeyBuilder.contentStandardPrefix(schoolId), undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    return { items: rows.sort((a, b) => a.title.localeCompare(b.title) || a.frameworkVersion.localeCompare(b.frameworkVersion)).map(contentStandardDto) };
  }

  async get(schoolId: string, contentStandardId: string, context: RequestContext): Promise<ContentStandardResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    return contentStandardDto(await this.load(client, schoolId, contentStandardId, context));
  }

  async load(client: Parameters<DynamoDBClientService['getItem']>[0], schoolId: string, contentStandardId: string, context: RequestContext, consistent = false): Promise<ContentStandardEntity> {
    const row = await this.dynamoDBClient.getItem<ContentStandardEntity>(client, context.tenantId, EntityKeyBuilder.contentStandard(schoolId, contentStandardId), consistent);
    if (!row) throw new NotFoundException({ code: 'CONTENT_STANDARD_NOT_FOUND', message: 'No such content standard at this school', meta: { contentStandardId } });
    return row;
  }

  async create(schoolId: string, dto: CreateContentStandardDto, context: RequestContext): Promise<ContentStandardResponseDto> {
    await assertStandardsOn(context.tenantId);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const contentStandardId = standardId(schoolId, dto.title, dto.version);
    const now = new Date().toISOString();
    const entity: ContentStandardEntity = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.contentStandard(schoolId, contentStandardId),
      entityType: 'CONTENT_STANDARD',
      contentStandardId,
      schoolId,
      title: dto.title,
      frameworkVersion: dto.version,
      ...(dto.publisher && { publisher: dto.publisher }),
      ...(dto.publicationYear !== undefined && { publicationYear: dto.publicationYear }),
      ...(dto.beginDate && { beginDate: dto.beginDate }),
      ...(dto.endDate && { endDate: dto.endDate }),
      createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1,
    };
    try {
      await this.audit.commit(client, context, [{
        Put: { TableName: this.dynamoDBClient.getTableName(), Item: entity, ConditionExpression: 'attribute_not_exists(entityKey)' },
      }], [{
        schoolId,
        action: 'CONTENT_STANDARD_CREATED',
        target: { type: 'ContentStandard', id: contentStandardId },
        after: { title: dto.title, version: dto.version },
      }]);
    } catch (error) {
      if ((error as { name?: string }).name === 'TransactionCanceledException') {
        throw new ConflictException({ code: 'CONTENT_STANDARD_EXISTS', message: 'This framework version is already held by the school', meta: { contentStandardId } });
      }
      throw error;
    }
    this.logger.log(`content standard created: schoolId=${schoolId} contentStandardId=${contentStandardId}`);
    return contentStandardDto(entity);
  }

  async update(schoolId: string, contentStandardId: string, dto: UpdateContentStandardDto, context: RequestContext): Promise<ContentStandardResponseDto> {
    await assertStandardsOn(context.tenantId);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const current = await this.load(client, schoolId, contentStandardId, context, true);
    const next = { ...current } as Record<string, unknown>;
    for (const [field, value] of Object.entries(dto)) {
      if (value === null) delete next[field];
      else if (value !== undefined) next[field] = value;
    }
    const begin = next.beginDate as string | undefined;
    const end = next.endDate as string | undefined;
    if (begin && end && begin > end) {
      throw new ConflictException({ code: 'CONTENT_STANDARD_DATES_INVALID', message: 'endDate is before beginDate', meta: { beginDate: begin, endDate: end } });
    }
    const fields = Object.keys(dto).filter((f) => (dto as Record<string, unknown>)[f] !== undefined).sort();
    const pick = (o: Record<string, unknown>) => Object.fromEntries(fields.map((f) => [f, o[f] ?? null]));
    const now = new Date().toISOString();
    try {
      await this.audit.commit(client, context, [
        versionedUpdate(this.dynamoDBClient.getTableName(), { tenantId: context.tenantId, entityKey: current.entityKey }, dto, current.version, context, now),
      ], [{
        schoolId,
        action: 'CONTENT_STANDARD_UPDATED',
        target: { type: 'ContentStandard', id: contentStandardId },
        before: pick(current as unknown as Record<string, unknown>),
        after: pick(next),
      }]);
    } catch (error) {
      if ((error as { name?: string }).name === 'TransactionCanceledException') {
        throw new ConflictException({ code: 'CONTENT_STANDARD_CHANGED', message: 'The content standard changed meanwhile; read it again and retry', meta: { contentStandardId } });
      }
      throw error;
    }
    return contentStandardDto({ ...(next as unknown as ContentStandardEntity), updatedAt: now, updatedBy: context.userId, version: current.version + 1 });
  }
}
