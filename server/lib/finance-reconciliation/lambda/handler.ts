/**
 * FIN-9.3 — the scheduled, read-only finance reconciliation for one tenant.
 *
 * EventBridge Scheduler invokes this once a day per tenant with
 * `{ tenantId }`. It reads that tenant's billing accounts, invoices, ledger
 * entries, credit notes and payments, and the agreements, activation locks
 * and fee structures the FIN-AG.3 checks read, from the finance table (one Query per
 * entity type, on its sort-key prefix: no Scan, nothing outside the tenant's
 * partition), runs reconcile(), and writes one Embedded Metric Format line
 * per check: `FinanceReconciliationViolations`, dimension `Check`, zeros
 * included, so "0 after remediation" is a data point and not a gap.
 *
 * It writes nothing to DynamoDB: its role holds dynamodb:Query on the finance
 * table and nothing else. EMF needs no CloudWatch grant.
 *
 * Budget. A tenant too large to read in one invocation would time out and
 * report nothing, or, worse, be reconciled on a partial read, where an
 * account without its ledger entries reads as drift. So the read stops at
 * the item budget or the time budget, whichever comes first, and a stopped
 * read is NOT reconciled: it emits `FinanceReconciliationTruncated` = 1 and
 * no violation counts. Every complete run emits Truncated = 0.
 *
 * The Queries are not one snapshot: a write that commits mid-run can
 * show as a one-off violation. The runbook says to re-run before acting.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  CHECKS,
  reconcile,
  type AccountRow,
  type Check,
  type CreditNoteRow,
  type InvoiceRow,
  type LedgerRow,
  type PaymentRow,
  type Violation,
} from '../reconcile';
import { agreementRowsByTenant, type AgreementRows } from '../agreements';
import { METRIC_NAMESPACE, TRUNCATED_METRIC, VIOLATIONS_METRIC } from '../metrics';


/** Sort-key prefix per entity type. `entityType` is matched exactly as well: a prefix alone never decides. */
export const SOURCES = [
  { entityType: 'BILLING_ACCOUNT', prefix: 'BILLING_ACCOUNT#' },
  { entityType: 'INVOICE', prefix: 'INVOICE#' },
  { entityType: 'LEDGER_ENTRY', prefix: 'LEDGER#' },
  { entityType: 'CREDIT_NOTE', prefix: 'CREDIT_NOTE#' },
  { entityType: 'PAYMENT', prefix: 'PAYMENT#' },
  { entityType: 'AGREEMENT', prefix: 'AGREEMENT#' },
  { entityType: 'AGREEMENT_ACTIVE_LOCK', prefix: 'AGREEMENT_ACTIVE_LOCK#' },
  { entityType: 'FEE_STRUCTURE', prefix: 'FEE_STRUCTURE#' },
] as const;

type EntityType = (typeof SOURCES)[number]['entityType'];

export interface Budget {
  /** Stop reading after this many items. */
  maxItems: number;
  /** Stop reading at this epoch millisecond. */
  deadline: number;
}

export interface LoadResult {
  rows: Record<EntityType, Record<string, unknown>[]>;
  itemsRead: number;
  truncated: boolean;
}

type Sender = Pick<DynamoDBDocumentClient, 'send'>;

export async function loadTenantRows(
  doc: Sender,
  table: string,
  tenantId: string,
  budget: Budget,
  now: () => number = Date.now,
): Promise<LoadResult> {
  const rows = Object.fromEntries(SOURCES.map((s) => [s.entityType, []])) as unknown as LoadResult['rows'];
  let itemsRead = 0;
  for (const source of SOURCES) {
    let startKey: Record<string, unknown> | undefined;
    do {
      if (itemsRead >= budget.maxItems || now() >= budget.deadline) return { rows, itemsRead, truncated: true };
      const page = await doc.send(
        new QueryCommand({
          TableName: table,
          KeyConditionExpression: 'tenantId = :tenant AND begins_with(entityKey, :prefix)',
          FilterExpression: 'entityType = :type',
          ExpressionAttributeValues: { ':tenant': tenantId, ':prefix': source.prefix, ':type': source.entityType },
          ExclusiveStartKey: startKey,
          Limit: 1000,
        }),
      );
      itemsRead += page.ScannedCount ?? page.Items?.length ?? 0;
      for (const item of page.Items ?? []) rows[source.entityType].push(item);
      startKey = page.LastEvaluatedKey;
    } while (startKey);
  }
  return { rows, itemsRead, truncated: false };
}

/**
 * Each line also publishes under the empty dimension set, so Sum of the
 * dimensionless metric is the run's total: one series an alarm can read
 * (a metric-math alarm takes at most 10 metrics; there are 21 checks).
 */
function emf(metric: string, value: number, dimensions: Record<string, string>, at: number, extra: Record<string, unknown>): string {
  const names = Object.keys(dimensions);
  return JSON.stringify({
    _aws: {
      Timestamp: at,
      CloudWatchMetrics: [{ Namespace: METRIC_NAMESPACE, Dimensions: names.length ? [names, []] : [[]], Metrics: [{ Name: metric, Unit: 'Count' }] }],
    },
    ...extra,
    ...dimensions,
    [metric]: value,
  });
}

/** One EMF line per check (zeros included), by `Check` and in total, so cardinality is fixed at CHECKS.length + 1. */
export function violationsEmf(violations: Violation[], tenantId: string, at: number): string[] {
  const byCheck = new Map<Check, number>(CHECKS.map((c) => [c, 0]));
  for (const v of violations) byCheck.set(v.check, (byCheck.get(v.check) ?? 0) + 1);
  return [...byCheck].map(([check, n]) => emf(VIOLATIONS_METRIC, n, { Check: check }, at, { tenantId }));
}

export function truncatedEmf(truncated: boolean, tenantId: string, at: number): string {
  return emf(TRUNCATED_METRIC, truncated ? 1 : 0, {}, at, { tenantId });
}

export interface RunResult {
  tenantId: string;
  ran: boolean;
  reason?: 'truncated';
  itemsRead: number;
  violations?: number;
  byCheck?: Partial<Record<Check, number>>;
}

export interface RunDeps {
  doc: Sender;
  table: string;
  budget: Budget;
  write?: (line: string) => void;
  now?: () => number;
  /** How many violations to log in full, for the operator who follows the metric. */
  logLimit?: number;
}

export async function runReconciliation(tenantId: string, deps: RunDeps): Promise<RunResult> {
  const write = deps.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const now = deps.now ?? Date.now;
  const loaded = await loadTenantRows(deps.doc, deps.table, tenantId, deps.budget, now);
  if (loaded.truncated) {
    write(truncatedEmf(true, tenantId, now()));
    write(JSON.stringify({ level: 'warn', action: 'finance.reconciliation.truncated', tenantId, itemsRead: loaded.itemsRead, maxItems: deps.budget.maxItems }));
    return { tenantId, ran: false, reason: 'truncated', itemsRead: loaded.itemsRead };
  }
  const { rows } = loaded;
  const empty: AgreementRows = { agreements: [], locks: [], invoices: [], feeTypes: new Map() };
  const agreements =
    agreementRowsByTenant([...rows.AGREEMENT, ...rows.AGREEMENT_ACTIVE_LOCK, ...rows.INVOICE, ...rows.FEE_STRUCTURE]).get(tenantId) ?? empty;
  const violations = reconcile(
    rows.BILLING_ACCOUNT as unknown as AccountRow[],
    rows.INVOICE as unknown as InvoiceRow[],
    rows.LEDGER_ENTRY as unknown as LedgerRow[],
    rows.CREDIT_NOTE as unknown as CreditNoteRow[],
    rows.PAYMENT as unknown as PaymentRow[],
    undefined,
    { agreements },
  );
  const at = now();
  write(truncatedEmf(false, tenantId, at));
  for (const line of violationsEmf(violations, tenantId, at)) write(line);
  for (const v of violations.slice(0, deps.logLimit ?? 50)) {
    write(JSON.stringify({ level: 'info', action: 'finance.reconciliation.violation', ...v }));
  }
  const byCheck: Partial<Record<Check, number>> = {};
  for (const v of violations) byCheck[v.check] = (byCheck[v.check] ?? 0) + 1;
  write(JSON.stringify({ level: 'info', action: 'finance.reconciliation.complete', tenantId, itemsRead: loaded.itemsRead, violations: violations.length, byCheck }));
  return { tenantId, ran: true, itemsRead: loaded.itemsRead, violations: violations.length, byCheck };
}

export interface ReconciliationEvent {
  tenantId?: unknown;
}

/** Leaves this much of the invocation for reconcile() and the metric lines after the read stops. */
export const SAFETY_MARGIN_MS = 60_000;

const TENANT_ID = /^[A-Za-z0-9-]{1,64}$/;

let doc: DynamoDBDocumentClient | undefined;

export async function handler(event: ReconciliationEvent, context?: { getRemainingTimeInMillis(): number }): Promise<RunResult> {
  const tenantId = event?.tenantId;
  if (typeof tenantId !== 'string' || !TENANT_ID.test(tenantId)) {
    throw new Error('finance reconciliation: the schedule input needs a tenantId');
  }
  const table = process.env.FINANCE_TABLE_NAME;
  if (!table) throw new Error('finance reconciliation: FINANCE_TABLE_NAME is not set');
  doc ??= DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const remaining = context?.getRemainingTimeInMillis() ?? 300_000;
  return runReconciliation(tenantId, {
    doc,
    table,
    budget: {
      maxItems: Number(process.env.RECONCILIATION_MAX_ITEMS) || 100_000,
      deadline: Date.now() + Math.max(0, remaining - SAFETY_MARGIN_MS),
    },
  });
}
