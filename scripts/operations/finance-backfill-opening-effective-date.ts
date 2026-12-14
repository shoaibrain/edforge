/// <reference types="node" />
/**
 * FIN-6.5 — fill `effectiveDate` on previous-balance ledger entries written
 * before FIN-6.4.
 *
 * Since FIN-6.4 a previous balance's ledger entries (the `opening_balance`
 * entry and each `OPENING#<accountId>` revision) carry `effectiveDate`, the
 * day the dues belong to, so a statement can show "previous dues as of …".
 * Older entries have only their posting `date`. This copies the account's
 * `openingBalanceAsOf` onto them.
 *
 * Writes one attribute, `effectiveDate`, on LEDGER_ENTRY rows. Amounts,
 * `date`, the GSI2 sort key, `version` and `updatedAt` are untouched, so
 * balances, statement periods and ordering are exactly as before.
 *
 * The as-of date is the account's CURRENT one. A first-set entry whose
 * as-of was later changed by a revision or a date-only edit gets the later
 * date; the earlier one is not recoverable for rows that predate the audit
 * rows (FIN-4.5). An account with no `openingBalanceAsOf` is reported
 * (`skipped_no_as_of`) and not written.
 *
 * Idempotent: the update is conditional on the row still being a ledger
 * entry with no `effectiveDate`, and, in the same transaction, on the
 * account's `openingBalanceAsOf` still being the date that was read (an edit
 * mid-run skips the row as `skipped_changed`). A re-run, or a row written mid-run, is
 * skipped. `OPENING_EFFECTIVE_DATE_MISSING` in
 * finance-balance-reconciliation.ts uses the same predicate, so after
 * `--apply` it reports 0 (apart from any `skipped_no_as_of` rows).
 *
 * Usage (dry run — the default; writes nothing):
 *   npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/finance-backfill-opening-effective-date.ts \
 *     --table edforge-finance-basic --region ap-south-1 --tenant <tenantId>
 *
 * Flags: --tenant <id> | --all-tenants, --apply, --limit N (as in
 * finance-backfill-billing-period-key.ts, whose parser this shares).
 *
 * Output: a CSV of the entries that need a date on stdout (with the
 * outcome), a summary on stderr. It carries tenant and account identifiers:
 * tee it to a private path such as ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}
 * and never commit it. Exit 0 = done (or dry run), 1 = runtime failure.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { parseArgs, type Args } from './finance-backfill-billing-period-key';
import { needsEffectiveDate } from '../../server/lib/finance-reconciliation/predicates';

export interface OpeningRow {
  tenantId: string;
  entityKey: string;
  entityType?: string;
  accountId?: string;
  openingBalanceAsOf?: unknown;
  entryId?: string;
  studentAccountId?: string;
  entryType?: string;
  referenceId?: string;
  effectiveDate?: unknown;
}

const AS_OF = /^\d{4}-\d{2}-\d{2}$/;

export interface PlannedDate {
  tenantId: string;
  entityKey: string;
  entryId?: string;
  accountId: string;
  entryType: string;
  effectiveDate?: string;
  /** The account row the date was read from; the write checks its as-of date is still that date. */
  accountKey?: string;
}

export function planBackfill(rows: OpeningRow[]): PlannedDate[] {
  const asOfByAccount = new Map<string, { asOf: string; key: string }>();
  for (const r of rows) {
    if (r.entityType !== 'BILLING_ACCOUNT' || !r.accountId) continue;
    if (typeof r.openingBalanceAsOf === 'string' && AS_OF.test(r.openingBalanceAsOf)) {
      asOfByAccount.set(`${r.tenantId}#${r.accountId}`, { asOf: r.openingBalanceAsOf, key: r.entityKey });
    }
  }
  const out: PlannedDate[] = [];
  for (const r of rows) {
    if (r.entityType !== 'LEDGER_ENTRY' || !needsEffectiveDate(r)) continue;
    const accountId = r.studentAccountId ?? '';
    const account = asOfByAccount.get(`${r.tenantId}#${accountId}`);
    out.push({
      tenantId: r.tenantId,
      entityKey: r.entityKey,
      entryId: r.entryId,
      accountId,
      entryType: r.entryType!,
      effectiveDate: account?.asOf,
      accountKey: account?.key,
    });
  }
  return out;
}

export type Outcome = 'would_write' | 'written' | 'skipped_changed' | 'skipped_no_as_of' | 'not_attempted_limit';

export function buildUpdate(table: string, p: PlannedDate & { effectiveDate: string }): ConstructorParameters<typeof UpdateCommand>[0] {
  return {
    TableName: table,
    Key: { tenantId: p.tenantId, entityKey: p.entityKey },
    UpdateExpression: 'SET effectiveDate = :d',
    ConditionExpression:
      'attribute_exists(entityKey) AND entityType = :ledger AND (attribute_not_exists(effectiveDate) OR effectiveDate = :empty)',
    ExpressionAttributeValues: { ':d': p.effectiveDate, ':ledger': 'LEDGER_ENTRY', ':empty': '' },
  };
}

/**
 * The ledger write plus a check, in one transaction, that the account's as-of
 * date is still the one the plan copied: an edit between the read and the
 * write cancels it (`skipped_changed`).
 */
export function buildTransaction(
  table: string,
  p: PlannedDate & { effectiveDate: string; accountKey: string },
): ConstructorParameters<typeof TransactWriteCommand>[0] {
  return {
    TransactItems: [
      {
        ConditionCheck: {
          TableName: table,
          Key: { tenantId: p.tenantId, entityKey: p.accountKey },
          ConditionExpression: 'openingBalanceAsOf = :d',
          ExpressionAttributeValues: { ':d': p.effectiveDate },
        },
      },
      { Update: buildUpdate(table, p) as never },
    ],
  };
}

export async function applyOne(
  doc: Pick<DynamoDBDocumentClient, 'send'>,
  table: string,
  p: PlannedDate,
): Promise<Outcome> {
  if (!p.effectiveDate || !p.accountKey) return 'skipped_no_as_of';
  try {
    await doc.send(new TransactWriteCommand(buildTransaction(table, { ...p, effectiveDate: p.effectiveDate, accountKey: p.accountKey })));
    return 'written';
  } catch (err) {
    const name = (err as { name?: string })?.name;
    if (name === 'TransactionCanceledException' || name === 'ConditionalCheckFailedException') return 'skipped_changed';
    throw err;
  }
}

const PROJECTION =
  'tenantId, entityKey, entityType, accountId, openingBalanceAsOf, entryId, studentAccountId, entryType, referenceId, effectiveDate';

export async function* readRows(
  doc: Pick<DynamoDBDocumentClient, 'send'>,
  args: Pick<Args, 'table' | 'tenant'>,
): AsyncGenerator<OpeningRow> {
  let startKey: Record<string, unknown> | undefined;
  const values = { ':account': 'BILLING_ACCOUNT', ':ledger': 'LEDGER_ENTRY' };
  do {
    const common = {
      TableName: args.table,
      FilterExpression: 'entityType IN (:account, :ledger)',
      ProjectionExpression: PROJECTION,
      ExclusiveStartKey: startKey,
    };
    const page = args.tenant
      ? await doc.send(new QueryCommand({
          ...common,
          KeyConditionExpression: 'tenantId = :tenant',
          ExpressionAttributeValues: { ...values, ':tenant': args.tenant },
        }))
      : await doc.send(new ScanCommand({ ...common, ExpressionAttributeValues: values }));
    for (const item of (page.Items ?? []) as OpeningRow[]) yield item;
    startKey = page.LastEvaluatedKey;
  } while (startKey);
}

export const CSV_HEADER = 'tenantId,accountId,entryId,entryType,effectiveDate,outcome';

export function toCsv(p: PlannedDate, outcome: Outcome): string {
  return [p.tenantId, p.accountId, p.entryId ?? '', p.entryType, p.effectiveDate ?? '', outcome].join(',');
}

export async function run(
  doc: Pick<DynamoDBDocumentClient, 'send'>,
  args: Args,
  out: (line: string) => void,
): Promise<{ plan: PlannedDate[]; counts: Record<Outcome, number> }> {
  const rows: OpeningRow[] = [];
  for await (const row of readRows(doc, args)) rows.push(row);
  const plan = planBackfill(rows);
  const counts: Record<Outcome, number> = {
    would_write: 0, written: 0, skipped_changed: 0, skipped_no_as_of: 0, not_attempted_limit: 0,
  };
  out(CSV_HEADER);
  let attempted = 0;
  for (const p of plan) {
    let outcome: Outcome;
    if (!p.effectiveDate) outcome = 'skipped_no_as_of';
    else if (!args.apply) outcome = 'would_write';
    else if (attempted >= args.limit) outcome = 'not_attempted_limit';
    else {
      attempted += 1;
      outcome = await applyOne(doc, args.table, p);
    }
    counts[outcome] += 1;
    out(toCsv(p, outcome));
  }
  return { plan, counts };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  process.stderr.write(
    `[opening-effective-date] table=${args.table} region=${args.region} ` +
      `scope=${args.tenant ? 'tenant' : 'all-tenants'} mode=${args.apply ? 'APPLY' : 'dry-run'}\n`,
  );
  const { plan, counts } = await run(doc, args, (line) => console.log(line));
  process.stderr.write(
    `[opening-effective-date] needDate=${plan.length} ` +
      Object.entries(counts).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`).join(' ') +
      '\n',
  );
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[opening-effective-date] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
