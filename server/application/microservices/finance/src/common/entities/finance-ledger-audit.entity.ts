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
import { getLogContext } from '@app/logger';
import { RequestContext } from './base.entity';
import type { LedgerAuditEntity, LedgerAuditInput } from './finance-ledger-audit.builder';
import { buildAuditEntity } from './finance-ledger-audit.builder';

export type { LedgerAuditAction, LedgerAuditSubjectType, LedgerAuditEntity, LedgerAuditInput } from './finance-ledger-audit.builder';

export const pickAuditFields = (source: object, keys: string[]): Record<string, unknown> =>
  Object.fromEntries(keys.map((k) => [k, (source as Record<string, unknown>)[k] ?? null]));

export function createLedgerAuditEntity(
  tenantId: string,
  input: LedgerAuditInput,
  context: Pick<RequestContext, 'userId' | 'role' | 'schoolRole' | 'correlationId' | 'noSecondPerson'>,
  now: string = new Date().toISOString(),
): LedgerAuditEntity {
  const correlationId = context.correlationId ?? getLogContext()?.correlationId;
  return buildAuditEntity(tenantId, input, { ...context, correlationId }, now);
}

/**
 * The audit Put to append to the TransactWrite of the change it describes.
 * Conditional on a fresh key, so it can never overwrite an earlier row.
 */
export function buildAuditPut(
  tableName: string,
  tenantId: string,
  input: LedgerAuditInput,
  context: Pick<RequestContext, 'userId' | 'role' | 'schoolRole' | 'correlationId' | 'noSecondPerson'>,
): { Put: { TableName: string; Item: LedgerAuditEntity; ConditionExpression: string } } {
  return {
    Put: {
      TableName: tableName,
      Item: createLedgerAuditEntity(tenantId, input, context),
      ConditionExpression: 'attribute_not_exists(entityKey)',
    },
  };
}
