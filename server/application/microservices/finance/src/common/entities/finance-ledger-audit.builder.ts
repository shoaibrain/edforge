/**
 * The ledger audit row, built without the request's log context, so an
 * operator script can write exactly the row the service writes.
 * createLedgerAuditEntity (finance-ledger-audit.entity.ts) adds the
 * request's correlation id and calls this.
 */
import { v4 as uuid } from 'uuid';
import type { LedgerAuditAction, LedgerAuditSubjectType } from '@aibrains/shared-types';
import { BaseEntity, GSIKeyBuilder } from './base.entity';

export type { LedgerAuditAction, LedgerAuditSubjectType };

export interface LedgerAuditEntity extends BaseEntity {
  entityType: 'FINANCE_AUDIT';
  auditId: string;
  action: LedgerAuditAction;
  subjectType: LedgerAuditSubjectType;
  subjectId: string;
  schoolId: string;
  studentId?: string;
  actorId: string;
  actorRole?: string;
  /** The finance-staff role at the school the change was made under (e.g. Accountant). */
  actorSchoolRole?: string;
  /** Joins the row to the request's log lines (CloudWatch, kept 7 years for finance). */
  correlationId?: string;
  /** #2357 — the actor asked for and made this money change alone, holding both an asking role and Principal. */
  noSecondPerson?: true;
  reason?: string;
  amount?: number;
  /** Ids this change touched, e.g. invoiceIds, ledgerEntryIds, paymentId. */
  refs?: Record<string, string | string[]>;
  /** Small before/after facts, e.g. `{ status: 'issued' }` → `{ status: 'cancelled' }`. */
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  occurredAt: string;
  gsi1pk: string;
  gsi1sk: string;
  gsi2pk?: string;
  gsi2sk?: string;
}

export interface LedgerAuditInput {
  action: LedgerAuditAction;
  subjectType: LedgerAuditSubjectType;
  subjectId: string;
  schoolId: string;
  studentId?: string;
  reason?: string;
  amount?: number;
  refs?: Record<string, string | string[] | undefined>;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}


export const ledgerAuditKeyPrefix = (subjectType: LedgerAuditInput['subjectType'], subjectId: string): string =>
  `AUDIT#FIN#${subjectType}#${subjectId}#`;

export const LEDGER_AUDIT_GSI_PREFIX = 'FINANCE_AUDIT#';

export function buildAuditEntity(
  tenantId: string,
  input: LedgerAuditInput,
  context: { userId: string; role?: string; schoolRole?: string; correlationId?: string; noSecondPerson?: boolean },
  now: string = new Date().toISOString(),
): LedgerAuditEntity {
  const auditId = uuid();
  const refs = input.refs
    ? (Object.fromEntries(Object.entries(input.refs).filter(([, v]) => v !== undefined)) as Record<string, string | string[]>)
    : undefined;
  return {
    tenantId,
    entityKey: `${ledgerAuditKeyPrefix(input.subjectType, input.subjectId)}${now}#${auditId}`,
    entityType: 'FINANCE_AUDIT',
    auditId,
    action: input.action,
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    schoolId: input.schoolId,
    ...(input.studentId ? { studentId: input.studentId } : {}),
    actorId: context.userId,
    ...(context.role ? { actorRole: context.role } : {}),
    ...(context.schoolRole ? { actorSchoolRole: context.schoolRole } : {}),
    ...(context.correlationId ? { correlationId: context.correlationId } : {}),
    ...(context.noSecondPerson ? { noSecondPerson: true as const } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.amount !== undefined ? { amount: input.amount } : {}),
    ...(refs && Object.keys(refs).length ? { refs } : {}),
    ...(input.before ? { before: input.before } : {}),
    ...(input.after ? { after: input.after } : {}),
    occurredAt: now,
    gsi1pk: GSIKeyBuilder.schoolScope(tenantId, input.schoolId),
    gsi1sk: `${LEDGER_AUDIT_GSI_PREFIX}${now}`,
    ...(input.studentId
      ? {
          gsi2pk: GSIKeyBuilder.studentScope(tenantId, input.studentId),
          gsi2sk: `${LEDGER_AUDIT_GSI_PREFIX}${now}`,
        }
      : {}),
    createdAt: now,
    createdBy: context.userId,
    updatedAt: now,
    updatedBy: context.userId,
    version: 1,
  };
}
