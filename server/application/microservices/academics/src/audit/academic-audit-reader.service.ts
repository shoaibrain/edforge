import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { decodeKey, encodeKey, gsiItemKey, gsiKeyNames, queryMatches } from '@app/common-utils';
import type { AcademicAuditRow } from '@app/common-utils';
import type { AcademicAuditEventDto, AcademicAuditListResponseDto, AcademicAuditQueryDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';

const DEFAULT_LIMIT = 50;
const PREFIX = 'AUDIT#ACAD#';

type StoredRow = AcademicAuditRow & { gsi1pk: string; gsi1sk: string };

/**
 * ACAD-10.B01 (#1266.3) — a school's academic audit trail, newest first, from
 * the rows the ACAD-1.B13 writer indexes on the school's GSI1 partition
 * (`AUDIT#ACAD#<changedAt>#<auditId>`). School leaders only: the caller's
 * scope at the school must be school-wide. A time range narrows the key
 * condition; entity, id and action filter what it reads, within the shared
 * list-read budget, with a cursor bound to the school. With `mine`, any
 * signed-in user with a role at the school reads only the rows they made.
 */
@Injectable()
export class AcademicAuditReaderService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly dataScopeService: DataScopeService,
  ) {}

  async list(query: AcademicAuditQueryDto, context: RequestContext, opts: { mine?: boolean } = {}): Promise<AcademicAuditListResponseDto> {
    if (query.id && !query.entity) {
      throw new BadRequestException({ code: 'AUDIT_QUERY_INVALID', message: 'Name the entity type with an id', meta: { field: 'entity' } });
    }
    if (query.from && query.to && query.from > query.to) {
      throw new BadRequestException({ code: 'AUDIT_QUERY_INVALID', message: 'from is after to', meta: { field: 'from' } });
    }
    const scope = await this.dataScopeService.resolveScope(context.userId, query.schoolId, context);
    if (!opts.mine && scope.type !== 'school') {
      throw new ForbiddenException({ code: 'ACADEMIC_AUDIT_SCHOOL_ONLY', message: 'The academic audit is read by school leaders', meta: { schoolId: query.schoolId } });
    }

    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, query.schoolId);
    const startKey = decodeKey(query.cursor, { expected: { tenantId: context.tenantId, gsi1pk }, keys: gsiKeyNames('GSI1') });
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const ranged = !!(query.from || query.to);
    const filters = ['entityType = :type'];
    const values: Record<string, unknown> = { ':pk': gsi1pk, ':type': 'ACADEMIC_AUDIT' };
    const names: Record<string, string> = {};
    if (ranged) {
      // Sort keys hold full ISO instants with milliseconds; `…:00Z` sorts after `…:00.500Z`, so a bound is normalised first.
      values[':lo'] = `${PREFIX}${query.from ? new Date(query.from).toISOString() : ''}`;
      values[':hi'] = `${PREFIX}${query.to ? new Date(query.to).toISOString() : '9999'}~`;
    } else {
      values[':prefix'] = PREFIX;
    }
    if (query.entity) {
      filters.push('#target.#type = :entity');
      names['#target'] = 'target';
      names['#type'] = 'type';
      values[':entity'] = query.entity;
    }
    if (query.id) {
      filters.push('#target.#id = :id');
      names['#target'] = 'target';
      names['#id'] = 'id';
      values[':id'] = query.id;
    }
    if (query.action) {
      filters.push('#action = :action');
      names['#action'] = 'action';
      values[':action'] = query.action;
    }
    if (opts.mine) {
      filters.push('#changedBy = :me');
      names['#changedBy'] = 'changedBy';
      values[':me'] = context.userId;
    }

    const page = await queryMatches<StoredRow>({
      read: async (exclusiveStartKey, pageSize) => {
        const r = await client.send(new QueryCommand({
          TableName: this.dynamoDBClient.getTableName(),
          IndexName: 'GSI1',
          KeyConditionExpression: ranged ? 'gsi1pk = :pk AND gsi1sk BETWEEN :lo AND :hi' : 'gsi1pk = :pk AND begins_with(gsi1sk, :prefix)',
          FilterExpression: filters.join(' AND '),
          ExpressionAttributeValues: values,
          ...(Object.keys(names).length && { ExpressionAttributeNames: names }),
          ScanIndexForward: false,
          Limit: pageSize,
          ExclusiveStartKey: exclusiveStartKey,
        }));
        return { items: (r.Items ?? []) as StoredRow[], lastEvaluatedKey: r.LastEvaluatedKey };
      },
      keyOf: (row) => gsiItemKey('GSI1', row),
      limit: query.limit ?? DEFAULT_LIMIT,
      startKey,
    });
    return {
      items: page.items.map(toEvent),
      ...(page.lastEvaluatedKey && { lastEvaluatedKey: encodeKey(page.lastEvaluatedKey) }),
      hasMore: page.hasMore,
      partial: page.partial,
    };
  }
}

export function toEvent(row: AcademicAuditRow): AcademicAuditEventDto {
  return {
    auditId: row.auditId,
    schoolId: row.schoolId,
    changedAt: row.changedAt,
    action: row.action,
    target: row.target,
    // Rows written before the writer stopped storing a name hold the actor's email there; the read never returns it.
    changedBy: row.changedBy,
    changes: row.changes ?? [],
    ...(row.before && { before: row.before }),
    ...(row.after && { after: row.after }),
    ...(row.reason && { reason: row.reason }),
  };
}
