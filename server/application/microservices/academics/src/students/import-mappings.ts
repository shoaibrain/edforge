import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import { importMappingSourceSchema, type ImportMappingListDto, type ImportMappingResponseDto, type SaveImportMappingDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';

export interface ImportMappingEntity extends BaseEntity {
  entityType: 'IMPORT_MAPPING';
  schoolId: string;
  source: string;
  label?: string;
  columns: Record<string, string>;
}

function toDto(e: ImportMappingEntity): ImportMappingResponseDto {
  return { source: e.source, ...(e.label && { label: e.label }), columns: e.columns, updatedBy: e.updatedBy ?? e.createdBy ?? '', updatedAt: e.updatedAt ?? e.createdAt ?? '' };
}

/**
 * ACAD-6.B08 (#1263.3) — a school's saved column mappings, one per import
 * source, so a list from the same system is matched without retyping. A
 * mapping names the file header each import field reads from; a save replaces
 * the source's mapping (the last save wins: it is a working preference, not a
 * record).
 */
@Injectable()
export class ImportMappingsService {
  private readonly logger = new Logger(ImportMappingsService.name);

  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  async save(schoolId: string, source: string, dto: SaveImportMappingDto, context: RequestContext): Promise<ImportMappingResponseDto> {
    if (!importMappingSourceSchema.safeParse(source).success) {
      throw new BadRequestException({ code: 'IMPORT_MAPPING_SOURCE_INVALID', message: 'The source is a lowercase slug of letters, digits, - or _ (up to 40)', meta: { source } });
    }
    const columns = Object.fromEntries(Object.entries(dto.columns).filter((e): e is [string, string] => typeof e[1] === 'string'));
    if (!Object.keys(columns).length) {
      throw new BadRequestException({ code: 'IMPORT_MAPPING_EMPTY', message: 'Match at least one column', meta: { source } });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.importMapping(schoolId, source);
    const existing = await this.dynamoDBClient.getItem<ImportMappingEntity>(client, context.tenantId, entityKey);
    const now = new Date().toISOString();
    const entity: ImportMappingEntity = {
      tenantId: context.tenantId, entityKey, entityType: 'IMPORT_MAPPING', schoolId, source, ...(dto.label && { label: dto.label }), columns,
      createdAt: existing?.createdAt ?? now, createdBy: existing?.createdBy ?? context.userId, updatedAt: now, updatedBy: context.userId, version: (existing?.version ?? 0) + 1,
    };
    await this.dynamoDBClient.putItem(client, entity);
    this.logger.log(`import mapping saved: schoolId=${schoolId} source=${source} fields=${Object.keys(columns).length}`);
    return toDto(entity);
  }

  async list(schoolId: string, context: RequestContext): Promise<ImportMappingListDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rows = await queryEveryPage<ImportMappingEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.query<ImportMappingEntity>(client, context.tenantId, `IMPORT_MAPPING#${schoolId}#`, undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    return { items: rows.sort((a, b) => a.source.localeCompare(b.source)).map(toDto) };
  }
}
