/**
 * People audit row (Platform Core S4, CORE-4.B10–B13; DATA-01).
 *
 * One row per change to who may do what — a role assignment or a user
 * account — in the tenant partition under `AUDIT#PEOPLE#<occurredAt>#<auditId>`,
 * so a time range is one sort-key range. The shape is the
 * `peopleAuditEventSchema` row of `@aibrains/shared-types` plus the keys.
 * `before` / `after` hold the changed record's access fields only, never
 * secrets.
 */

import type { BaseEntity } from './base.entity';

export const PEOPLE_AUDIT_PREFIX = 'AUDIT#PEOPLE#';

export type PeopleAuditTargetType = 'ROLE_ASSIGNMENT' | 'USER' | 'STAFF' | 'TENANT' | 'WORKSPACE_SETTINGS' | 'EDUCATION_ORGANIZATION';

export interface PeopleAuditEntry extends Omit<BaseEntity, 'createdBy' | 'updatedAt' | 'updatedBy' | 'version'> {
  entityType: 'PEOPLE_AUDIT';
  auditId: string;
  occurredAt: string;
  action: string;
  actor: { userId: string; kind: 'user' | 'system' };
  target: { type: PeopleAuditTargetType; id: string };
  subject: { userId?: string; staffId?: string; studentId?: string; schoolId?: string };
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  reason?: string;
  correlationId?: string;
}

export function peopleAuditKey(occurredAt: string, auditId: string): string {
  return `${PEOPLE_AUDIT_PREFIX}${occurredAt}#${auditId}`;
}
