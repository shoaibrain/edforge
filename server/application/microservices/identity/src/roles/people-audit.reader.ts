import { ForbiddenException, Injectable } from '@nestjs/common';
import { decodeKey, encodeKey, queryMatches, TABLE_KEY_NAMES, tableItemKey } from '@app/common-utils';
import type { PeopleAuditEventDto, PeopleAuditListResponseDto, PeopleAuditQueryDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder, RequestContext } from '../common/entities/base.entity';
import { effectiveSchoolRoles, type RoleAssignment } from '../common/entities/role-assignment.entity';
import { PEOPLE_AUDIT_PREFIX, type PeopleAuditEntry } from '../common/entities/people-audit.entity';

const DEFAULT_LIMIT = 50;

/**
 * GET /audit/people (CORE-4.B13): the people audit trail, newest first.
 * TenantAdmin reads every row; a Principal reads the rows about their own
 * school only, and must name it (`schoolId`) and hold an active, unexpired
 * Principal role there. Filters: userId, staffId, studentId, schoolId, a
 * from/to range on occurredAt, and a cursor. `mine` (?scope=mine) lets any
 * signed-in user read the rows they made or that are about them, nothing else.
 */
@Injectable()
export class PeopleAuditReader {
  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  async list(query: PeopleAuditQueryDto, context: RequestContext, opts: { mine?: boolean } = {}): Promise<PeopleAuditListResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    if (!opts.mine && context.globalRole !== 'TenantAdmin') {
      if (!query.schoolId) {
        throw new ForbiddenException({ code: 'PEOPLE_AUDIT_FORBIDDEN', message: 'Name your school (schoolId) to read its people audit' });
      }
      const own = await this.dynamoDBClient.getItem<RoleAssignment>(
        client, context.tenantId, EntityKeyBuilder.roleAssignment(context.userId, query.schoolId),
      );
      const principal = !!own && own.isActive && (!own.expiresAt || new Date(own.expiresAt) > new Date())
        && effectiveSchoolRoles(own).includes('Principal');
      if (!principal) {
        throw new ForbiddenException({ code: 'PEOPLE_AUDIT_FORBIDDEN', message: 'Only TenantAdmin, or a Principal for their own school, reads the people audit' });
      }
    }

    const filters = ['entityType = :type'];
    const values: Record<string, unknown> = { ':type': 'PEOPLE_AUDIT' };
    const names: Record<string, string> = {};
    if (opts.mine) {
      filters.push('(#actor.#actorUserId = :me OR #subject.#subjectUserId = :me)');
      names['#actor'] = 'actor';
      names['#actorUserId'] = 'userId';
      names['#subject'] = 'subject';
      names['#subjectUserId'] = 'userId';
      values[':me'] = context.userId;
    }
    for (const field of (opts.mine ? ['schoolId'] : ['userId', 'staffId', 'studentId', 'schoolId']) as ('userId' | 'staffId' | 'studentId' | 'schoolId')[]) {
      if (!query[field]) continue;
      filters.push(`#subject.#${field} = :${field}`);
      names['#subject'] = 'subject';
      names[`#${field}`] = field;
      values[`:${field}`] = query[field];
    }
    if (query.from) {
      filters.push('occurredAt >= :from');
      values[':from'] = query.from;
    }
    if (query.to) {
      filters.push('occurredAt <= :to');
      values[':to'] = query.to;
    }

    const page = await queryMatches<PeopleAuditEntry>({
      read: async (startKey, pageSize) => {
        const r = await this.dynamoDBClient.query<PeopleAuditEntry>(
          client, context.tenantId, PEOPLE_AUDIT_PREFIX, filters.join(' AND '), values,
          Object.keys(names).length ? names : undefined, pageSize, startKey, false,
        );
        return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
      },
      keyOf: tableItemKey,
      limit: query.limit ?? DEFAULT_LIMIT,
      startKey: decodeKey(query.cursor, { expected: { tenantId: context.tenantId }, keys: TABLE_KEY_NAMES }),
    });
    const redact = opts.mine && context.globalRole !== 'TenantAdmin' && await this.isPortalOnly(client, context);
    return {
      items: page.items.map((row) => (redact ? withoutDetail(toEvent(row)) : toEvent(row))),
      lastEvaluatedKey: encodeKey(page.lastEvaluatedKey),
      hasMore: page.hasMore,
    };
  }

  /** True when every live role the caller holds is Parent or Student (or they hold none). */
  private async isPortalOnly(client: unknown, context: RequestContext): Promise<boolean> {
    const page = await this.dynamoDBClient.query<RoleAssignment>(
      client as never, context.tenantId, `USER#${context.userId}#ROLE#`, 'isActive = :isActive', { ':isActive': true },
    );
    const now = Date.now();
    const roles = page.items
      .filter((r) => !r.expiresAt || Date.parse(r.expiresAt) > now)
      .flatMap((r) => effectiveSchoolRoles(r));
    return roles.every((r) => r === 'Parent' || r === 'Student');
  }
}

/** A parent or student reading their own trail sees what happened, not the reason or the before/after record. */
function withoutDetail(event: PeopleAuditEventDto): PeopleAuditEventDto {
  const { before: _before, after: _after, reason: _reason, ...rest } = event;
  return rest;
}

export function toEvent(row: PeopleAuditEntry): PeopleAuditEventDto {
  return {
    auditId: row.auditId,
    occurredAt: row.occurredAt,
    action: row.action,
    actor: row.actor,
    target: row.target,
    subject: row.subject,
    ...(row.before && { before: row.before }),
    ...(row.after && { after: row.after }),
    ...(row.reason && { reason: row.reason }),
    ...(row.correlationId && { correlationId: row.correlationId }),
  };
}
