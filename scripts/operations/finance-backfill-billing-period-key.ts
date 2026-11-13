/// <reference types="node" />
/**
 * FIN-2.6 — fill `billingPeriodKey` on invoices written before FIN-2.5.
 *
 * FIN-2.5 stores `billingPeriodKey = normaliseBillingPeriod(billingPeriod)`
 * on every new invoice, and the duplicate-period guard compares keys. Older
 * rows fall back to normalising the label at read time, so the guard is
 * already correct for them; this backfill makes the stored key the only
 * source, so the fallback can be removed later.
 *
 * Writes one attribute, `billingPeriodKey`, on INVOICE rows that have a
 * billing-period label and no key. The key comes from the service's own
 * normaliser, so a filled row is byte-identical to one the service writes.
 * `version` and `updatedAt` are left alone: the key is derived from a label
 * the invoice already holds, so nothing about the invoice changes, and a
 * version bump would turn a concurrent edit into a conflict.
 *
 * Idempotent: the update is conditional on the key still being absent and
 * the label being the one the key was computed from. A re-run, or a row the
 * service touched mid-run, is skipped. `BILLING_PERIOD_KEY_MISSING` in
 * finance-balance-reconciliation.ts uses the same predicate, so after
 * `--apply` it reports 0.
 *
 * Usage (dry run — the default; writes nothing):
 *   npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/finance-backfill-billing-period-key.ts \
 *     --table edforge-finance-basic --region ap-south-1 --tenant <tenantId>
 *
 * Flags:
 *   --tenant <id>    Query one tenant's partition (required unless --all-tenants).
 *   --all-tenants    Scan the whole pooled table, deliberately.
 *   --apply          Write the keys. Without it, nothing is written.
 *   --limit N        Write at most N keys this run (resume by re-running).
 *
 * Output: a CSV of the rows that need a key on stdout (with the outcome),
 * a summary on stderr. It carries tenant and invoice identifiers: tee it to a
 * private path such as ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys} and
 * never commit it. Exit 0 = done (or dry run), 1 = runtime failure.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { normaliseBillingPeriod } from '../../server/application/microservices/finance/src/common/utils/billing-period';

export interface InvoicePeriodRow {
  tenantId: string;
  entityKey: string;
  invoiceId?: string;
  invoiceNumber?: string;
  schoolId?: string;
  billingPeriod?: unknown;
  billingPeriodKey?: unknown;
}

/** The key the service would store for this row, or undefined when it has no usable label. */
export function expectedBillingPeriodKey(row: { billingPeriod?: unknown }): string | undefined {
  if (typeof row.billingPeriod !== 'string') return undefined;
  return normaliseBillingPeriod(row.billingPeriod) || undefined;
}

/** True when the row has a label but no stored key: what the backfill fills and the check reports. */
export function needsBillingPeriodKey(row: { billingPeriod?: unknown; billingPeriodKey?: unknown }): boolean {
  if (expectedBillingPeriodKey(row) === undefined) return false;
  return typeof row.billingPeriodKey !== 'string' || row.billingPeriodKey === '';
}

export interface PlannedKey {
  tenantId: string;
  entityKey: string;
  invoiceId?: string;
  invoiceNumber?: string;
  schoolId?: string;
  billingPeriod: string;
  billingPeriodKey: string;
}

export function planBackfill(rows: InvoicePeriodRow[]): PlannedKey[] {
  const out: PlannedKey[] = [];
  for (const row of rows) {
    if (!needsBillingPeriodKey(row)) continue;
    out.push({
      tenantId: row.tenantId,
      entityKey: row.entityKey,
      invoiceId: row.invoiceId,
      invoiceNumber: row.invoiceNumber,
      schoolId: row.schoolId,
      billingPeriod: row.billingPeriod as string,
      billingPeriodKey: expectedBillingPeriodKey(row)!,
    });
  }
  return out;
}

export type Outcome = 'would_write' | 'written' | 'skipped_changed' | 'not_attempted_limit';

export function buildUpdate(table: string, p: PlannedKey): ConstructorParameters<typeof UpdateCommand>[0] {
  return {
    TableName: table,
    Key: { tenantId: p.tenantId, entityKey: p.entityKey },
    UpdateExpression: 'SET billingPeriodKey = :key',
    ConditionExpression:
      'attribute_exists(entityKey) AND entityType = :invoice AND billingPeriod = :label ' +
      'AND (attribute_not_exists(billingPeriodKey) OR billingPeriodKey = :empty)',
    ExpressionAttributeValues: {
      ':key': p.billingPeriodKey,
      ':invoice': 'INVOICE',
      ':label': p.billingPeriod,
      ':empty': '',
    },
  };
}

export async function applyOne(
  doc: Pick<DynamoDBDocumentClient, 'send'>,
  table: string,
  p: PlannedKey,
): Promise<Outcome> {
  try {
    await doc.send(new UpdateCommand(buildUpdate(table, p)));
    return 'written';
  } catch (err) {
    if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') return 'skipped_changed';
    throw err;
  }
}

export interface Args {
  table: string;
  region: string;
  tenant?: string;
  allTenants: boolean;
  apply: boolean;
  limit: number;
}

export function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const table = get('--table');
  const region = get('--region');
  if (!table) throw new Error('Missing required arg: --table');
  if (!region) throw new Error('Missing required arg: --region');
  const tenant = get('--tenant');
  const allTenants = argv.includes('--all-tenants');
  if (!tenant && !allTenants) throw new Error('Pass --tenant <id>, or --all-tenants to scan the whole table');
  if (tenant && allTenants) throw new Error('Pass --tenant or --all-tenants, not both');
  const rawLimit = get('--limit');
  const limit = rawLimit === undefined ? Infinity : Number(rawLimit);
  if (!Number.isInteger(limit) && limit !== Infinity) throw new Error('--limit must be a whole number');
  if (limit < 1) throw new Error('--limit must be at least 1');
  return { table, region, tenant, allTenants, apply: argv.includes('--apply'), limit };
}

const PROJECTION = 'tenantId, entityKey, invoiceId, invoiceNumber, schoolId, billingPeriod, billingPeriodKey';

export async function* readInvoices(
  doc: Pick<DynamoDBDocumentClient, 'send'>,
  args: Pick<Args, 'table' | 'tenant'>,
): AsyncGenerator<InvoicePeriodRow> {
  let startKey: Record<string, unknown> | undefined;
  do {
    const common = {
      TableName: args.table,
      // Exact match: INVOICE_NUMBER sentinels and other INVOICE-prefixed rows are not invoices.
      FilterExpression: 'entityType = :invoice',
      ProjectionExpression: PROJECTION,
      ExclusiveStartKey: startKey,
    };
    const page = args.tenant
      ? await doc.send(new QueryCommand({
          ...common,
          KeyConditionExpression: 'tenantId = :tenant',
          ExpressionAttributeValues: { ':tenant': args.tenant, ':invoice': 'INVOICE' },
        }))
      : await doc.send(new ScanCommand({ ...common, ExpressionAttributeValues: { ':invoice': 'INVOICE' } }));
    for (const item of (page.Items ?? []) as InvoicePeriodRow[]) yield item;
    startKey = page.LastEvaluatedKey;
  } while (startKey);
}

function csvCell(v: string | undefined): string {
  const s = v ?? '';
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const CSV_HEADER = 'tenantId,invoiceId,invoiceNumber,schoolId,billingPeriod,billingPeriodKey,outcome';

export function toCsv(p: PlannedKey, outcome: Outcome): string {
  return [p.tenantId, p.invoiceId, p.invoiceNumber, p.schoolId, p.billingPeriod, p.billingPeriodKey, outcome]
    .map(csvCell)
    .join(',');
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  process.stderr.write(
    `[billing-period-key] table=${args.table} region=${args.region} ` +
      `scope=${args.tenant ? 'tenant' : 'all-tenants'} mode=${args.apply ? 'APPLY' : 'dry-run'}\n`,
  );

  const rows: InvoicePeriodRow[] = [];
  for await (const row of readInvoices(doc, args)) rows.push(row);
  const plan = planBackfill(rows);
  const counts: Record<Outcome, number> = { would_write: 0, written: 0, skipped_changed: 0, not_attempted_limit: 0 };

  console.log(CSV_HEADER);
  let attempted = 0;
  for (const p of plan) {
    let outcome: Outcome;
    if (!args.apply) outcome = 'would_write';
    else if (attempted >= args.limit) outcome = 'not_attempted_limit';
    else {
      attempted += 1;
      outcome = await applyOne(doc, args.table, p);
    }
    counts[outcome] += 1;
    console.log(toCsv(p, outcome));
  }

  const keyed = rows.filter((r) => !needsBillingPeriodKey(r) && expectedBillingPeriodKey(r) !== undefined).length;
  process.stderr.write(
    `[billing-period-key] invoices=${rows.length} alreadyKeyed=${keyed} ` +
      `noLabel=${rows.length - keyed - plan.length} needKey=${plan.length} ` +
      Object.entries(counts).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`).join(' ') +
      '\n',
  );
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[billing-period-key] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
