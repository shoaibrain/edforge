import { Logger } from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import { getLogContext } from '@app/logger';
import { recordCoreMetric } from '@app/common-utils';
import { DynamoDBClientService } from './dynamodb-client.service';
import type { RequestContext } from '../entities/base.entity';
import type { RoleAssignment } from '../entities/role-assignment.entity';
import type { User } from '../entities/user.entity';
import { PeopleAuditEntry, peopleAuditKey } from '../entities/people-audit.entity';

export interface PeopleAuditEvent {
  action: string;
  target: PeopleAuditEntry['target'];
  subject: PeopleAuditEntry['subject'];
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  reason?: string;
  /** `system` for writes no person made (role sync, the expiry cleanup). */
  actorKind?: 'user' | 'system';
  actorUserId?: string;
}

/**
 * Writes people audit rows (CORE-4.B10–B12). Called after the change it
 * records has been written. A failed audit write never fails the change; it
 * is logged and counted as `PeopleAuditWriteFailure` so the gap is visible.
 */
export class PeopleAuditService {
  private readonly logger = new Logger(PeopleAuditService.name);

  constructor(private readonly dynamoDBClient: DynamoDBClientService) {}

  async record(context: RequestContext, event: PeopleAuditEvent): Promise<void> {
    const row = peopleAuditRow(context, event);
    try {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      await this.dynamoDBClient.putItem(client, row);
    } catch (err: unknown) {
      this.logger.error(`people audit write failed: action=${event.action} target=${event.target.type} error=${err instanceof Error ? err.message : String(err)}`);
      recordCoreMetric('PeopleAuditWriteFailure', { Service: 'identity', Action: event.action });
    }
  }
}

/** The access fields of a role row, for `before` / `after`. */
export function roleAuditSnapshot(row: Partial<RoleAssignment> | null | undefined): Record<string, unknown> | undefined {
  if (!row) return undefined;
  return {
    role: row.role,
    roles: row.roles,
    isActive: row.isActive,
    ...(row.expiresAt !== undefined && { expiresAt: row.expiresAt }),
    ...(row.departmentId !== undefined && { departmentId: row.departmentId }),
    ...(row.permissionOverrides !== undefined && { permissionOverrides: row.permissionOverrides }),
    ...(row.grants !== undefined && { grants: row.grants.map((g) => ({ role: g.role, source: g.source, ...(g.sourceId && { sourceId: g.sourceId }) })) }),
  };
}

export function roleAuditTarget(userId: string, schoolId: string): Pick<PeopleAuditEvent, 'target' | 'subject'> {
  return { target: { type: 'ROLE_ASSIGNMENT', id: `USER#${userId}#ROLE#${schoolId}` }, subject: { userId, schoolId } };
}

/** The account fields of a user, for `before` / `after` (no secrets, no contact details beyond the login email). */
export function userAuditSnapshot(user: Partial<User> | null | undefined): Record<string, unknown> | undefined {
  if (!user) return undefined;
  return {
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    globalRole: user.globalRole,
    status: user.status,
    ...(user.staffId !== undefined && { staffId: user.staffId }),
    ...(user.mfaEnabled !== undefined && { mfaEnabled: user.mfaEnabled }),
  };
}

export function userAuditTarget(userId: string, schoolId?: string): Pick<PeopleAuditEvent, 'target' | 'subject'> {
  return { target: { type: 'USER', id: userId }, subject: { userId, ...(schoolId && { schoolId }) } };
}

/**
 * CORE-6.B05 — the people audit row for an event, for a caller that writes it
 * in its own transaction (exactly one row with the change it records).
 */
export function peopleAuditRow(context: RequestContext, event: PeopleAuditEvent): PeopleAuditEntry {
  const occurredAt = new Date().toISOString();
  const auditId = uuid();
  const correlationId = getLogContext()?.correlationId;
  return {
    tenantId: context.tenantId,
    entityKey: peopleAuditKey(occurredAt, auditId),
    entityType: 'PEOPLE_AUDIT',
    auditId,
    occurredAt,
    createdAt: occurredAt,
    action: event.action,
    actor: { userId: event.actorUserId ?? context.userId, kind: event.actorKind ?? 'user' },
    target: event.target,
    subject: event.subject,
    ...(event.before && { before: event.before }),
    ...(event.after && { after: event.after }),
    ...(event.reason && { reason: event.reason }),
    ...(correlationId && { correlationId }),
  };
}
