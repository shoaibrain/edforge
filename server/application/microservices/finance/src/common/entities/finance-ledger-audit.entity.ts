/**
 * Finance ledger audit row (FIN-4.1, decision D-12).
 *
 * One row per money-changing or money-defining operation, written in the
 * SAME TransactWrite as the change it describes: if the change rolls back,
 * so does its audit row, and a committed change always has one.
 *
 * Keys (no new GSI):
 * - PK `tenantId`, SK `AUDIT#FIN#{subjectType}#{subjectId}#{occurredAt}#{auditId}`.
 *   Every row about one subject is one `begins_with` query, in time order.
 * - GSI1 (school scope) `FINANCE_AUDIT#{occurredAt}`: the school's audit feed.
 * - GSI2 (student scope) `FINANCE_AUDIT#{occurredAt}`, only when the row concerns
 *   a student: the student's audit feed. GSI2 is overloaded by entity type, so
 *   readers must use a `FINANCE_AUDIT#` prefix.
 *
 * Content: the actor (user id and role), the reason, amounts and the ids the
 * change touched. No names, emails or other personal data beyond ids.
 *
 * `FinanceAuditEventEntity` (`AUDIT#FINANCE_BULK#…`) stays the best-effort
 * trail for bulk exports and jobs; this row is the durable money trail.
 */
import { v4 as uuid } from 'uuid';
import { getLogContext } from '@app/logger';
import type { LedgerAuditAction, LedgerAuditSubjectType } from '@aibrains/shared-types';
import { BaseEntity, GSIKeyBuilder, RequestContext } from './base.entity';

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

export const ledgerAuditKeyPrefix = (subjectType: LedgerAuditSubjectType, subjectId: string): string =>
  `AUDIT#FIN#${subjectType}#${subjectId}#`;

export const LEDGER_AUDIT_GSI_PREFIX = 'FINANCE_AUDIT#';

export const pickAuditFields = (source: object, keys: string[]): Record<string, unknown> =>
  Object.fromEntries(keys.map((k) => [k, (source as Record<string, unknown>)[k] ?? null]));

export function createLedgerAuditEntity(
  tenantId: string,
  input: LedgerAuditInput,
  context: Pick<RequestContext, 'userId' | 'role' | 'schoolRole' | 'correlationId'>,
  now: string = new Date().toISOString(),
): LedgerAuditEntity {
  const correlationId = context.correlationId ?? getLogContext()?.correlationId;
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
    ...(correlationId ? { correlationId } : {}),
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

/**
 * The audit Put to append to the TransactWrite of the change it describes.
 * Conditional on a fresh key, so it can never overwrite an earlier row.
 */
export function buildAuditPut(
  tableName: string,
  tenantId: string,
  input: LedgerAuditInput,
  context: Pick<RequestContext, 'userId' | 'role' | 'schoolRole' | 'correlationId'>,
): { Put: { TableName: string; Item: LedgerAuditEntity; ConditionExpression: string } } {
  return {
    Put: {
      TableName: tableName,
      Item: createLedgerAuditEntity(tenantId, input, context),
      ConditionExpression: 'attribute_not_exists(entityKey)',
    },
  };
}
