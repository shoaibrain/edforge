/// <reference types="node" />
/**
 * Sprint 11 Phase 2 — give existing payments the receipt-number lookup key.
 *
 * Receipt-number search on GET /finance/schools/:schoolId/payments?search=RCP-…
 * is a prefix query on GSI3 (`gsi3pk = TENANT#{tid}#SCHOOL#{schoolId}`,
 * `gsi3sk = RECEIPT#{receiptNumber}`). The service writes those two attributes
 * when a payment completes; payments completed before that have none, so their
 * receipt numbers are not searchable until this script runs.
 *
 * What it reads, per tenant: PAYMENT rows (projected to the key, school,
 * receipt number and the two GSI3 attributes). What it writes (only with
 * --apply): `gsi3pk` and `gsi3sk` on a payment that has a receipt number and
 * no gsi3sk. Each update is conditional on gsi3sk still being absent and the
 * receipt number unchanged, so a re-run, or a payment the service keyed
 * mid-run, is skipped. No other attribute is written; nothing is deleted.
 * Voided and refunded payments keep their receipt number and are keyed too:
 * their receipts stay viewable and findable.
 *
 * Usage (dry run — the default; writes nothing):
 *   npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/finance-backfill-receipt-number-keys.ts \
 *     --table edforge-finance-basic --region <region> --tenant <tenantId>
 *
 * Flags:
 *   --tenant <id>    Query one tenant's partition (required unless --all-tenants).
 *   --all-tenants    Scan the whole pooled table, deliberately.
 *   --apply          Write the keys. Without it, nothing is written.
 *   --limit N        Write at most N payments this run (resume by re-running).
 *
 * Output: CSV on stdout, summary on stderr. It carries tenant and payment
 * identifiers: tee it to a private path such as
 * ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys} and never commit it.
 * Exit 0 = done; 1 = runtime failure.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { GSIKeyBuilder } from '../../server/application/microservices/finance/src/common/entities/base.entity';

export interface PaymentKeyRow {
  tenantId: string;
  entityKey: string;
  paymentId?: string;
  schoolId?: string;
  receiptNumber?: string | null;
  gsi3pk?: string;
  gsi3sk?: string;
}

export interface PlannedKey {
  tenantId: string;
  entityKey: string;
  paymentId?: string;
  schoolId: string;
  receiptNumber: string;
  gsi3pk: string;
  gsi3sk: string;
}

export interface KeyPlan {
  toKey: PlannedKey[];
  alreadyKeyed: number;
  noReceipt: number;
  /** A gsi3sk that is not this payment's own receipt key: reported, never overwritten. */
  conflicting: PaymentKeyRow[];
}

export function planKeys(rows: PaymentKeyRow[]): KeyPlan {
  const plan: KeyPlan = { toKey: [], alreadyKeyed: 0, noReceipt: 0, conflicting: [] };
  for (const row of rows) {
    if (!row.receiptNumber || !row.schoolId) {
      plan.noReceipt += 1;
      continue;
    }
    const gsi3pk = GSIKeyBuilder.invoiceLookup(row.tenantId, row.schoolId);
    const gsi3sk = GSIKeyBuilder.receiptNumber(row.receiptNumber);
    if (row.gsi3sk === undefined && row.gsi3pk === undefined) {
      plan.toKey.push({
        tenantId: row.tenantId,
        entityKey: row.entityKey,
        paymentId: row.paymentId,
        schoolId: row.schoolId,
        receiptNumber: row.receiptNumber,
        gsi3pk,
        gsi3sk,
      });
    } else if (row.gsi3pk === gsi3pk && row.gsi3sk === gsi3sk) {
      plan.alreadyKeyed += 1;
    } else {
      plan.conflicting.push(row);
    }
  }
  return plan;
}

export function buildKeyUpdate(table: string, p: PlannedKey): ConstructorParameters<typeof UpdateCommand>[0] {
  return {
    TableName: table,
    Key: { tenantId: p.tenantId, entityKey: p.entityKey },
    UpdateExpression: 'SET gsi3pk = :pk, gsi3sk = :sk',
    ConditionExpression:
      'attribute_exists(entityKey) AND entityType = :payment AND receiptNumber = :receipt '
      + 'AND attribute_not_exists(gsi3pk) AND attribute_not_exists(gsi3sk)',
    ExpressionAttributeValues: {
      ':pk': p.gsi3pk,
      ':sk': p.gsi3sk,
      ':payment': 'PAYMENT',
      ':receipt': p.receiptNumber,
    },
  };
}

export type KeyOutcome = 'would_write' | 'written' | 'skipped_changed' | 'not_attempted_limit';

export async function keyOne(
  doc: Pick<DynamoDBDocumentClient, 'send'>,
  table: string,
  p: PlannedKey,
): Promise<KeyOutcome> {
  try {
    await doc.send(new UpdateCommand(buildKeyUpdate(table, p)));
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

export async function loadPayments(
  doc: Pick<DynamoDBDocumentClient, 'send'>,
  args: Pick<Args, 'table' | 'tenant'>,
): Promise<PaymentKeyRow[]> {
  const rows: PaymentKeyRow[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const common = {
      TableName: args.table,
      FilterExpression: 'entityType = :payment',
      ProjectionExpression: 'tenantId, entityKey, paymentId, schoolId, receiptNumber, gsi3pk, gsi3sk',
      ExclusiveStartKey: startKey,
    };
    const page = args.tenant
      ? await doc.send(new QueryCommand({
          ...common,
          KeyConditionExpression: 'tenantId = :tenant AND begins_with(entityKey, :prefix)',
          ExpressionAttributeValues: { ':tenant': args.tenant, ':prefix': 'PAYMENT#', ':payment': 'PAYMENT' },
        }))
      : await doc.send(new ScanCommand({ ...common, ExpressionAttributeValues: { ':payment': 'PAYMENT' } }));
    rows.push(...((page.Items ?? []) as PaymentKeyRow[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return rows;
}

function csvCell(v: string | number | undefined | null): string {
  const s = v === undefined || v === null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const csv = (cells: (string | number | undefined | null)[]) => cells.map(csvCell).join(',');

export const CSV_HEADER = 'kind,tenantId,schoolId,paymentId,receiptNumber,outcome';

export function keyCsv(p: PlannedKey, outcome: KeyOutcome): string {
  return csv(['RECEIPT_KEY', p.tenantId, p.schoolId, p.paymentId, p.receiptNumber, outcome]);
}

export function conflictCsv(row: PaymentKeyRow): string {
  return csv(['GSI3_CONFLICT', row.tenantId, row.schoolId, row.paymentId, row.receiptNumber, `left as is: gsi3sk=${row.gsi3sk ?? ''}`]);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  process.stderr.write(
    `[receipt-number-keys] table=${args.table} region=${args.region} ` +
      `scope=${args.tenant ? 'tenant' : 'all-tenants'} mode=${args.apply ? 'APPLY' : 'dry-run'}\n`,
  );

  const rows = await loadPayments(doc, args);
  const plan = planKeys(rows);
  const counts: Record<KeyOutcome, number> = { would_write: 0, written: 0, skipped_changed: 0, not_attempted_limit: 0 };

  console.log(CSV_HEADER);
  let attempted = 0;
  for (const p of plan.toKey) {
    let outcome: KeyOutcome;
    if (!args.apply) outcome = 'would_write';
    else if (attempted >= args.limit) outcome = 'not_attempted_limit';
    else {
      attempted += 1;
      outcome = await keyOne(doc, args.table, p);
    }
    counts[outcome] += 1;
    console.log(keyCsv(p, outcome));
  }
  for (const row of plan.conflicting) console.log(conflictCsv(row));

  process.stderr.write(
    `[receipt-number-keys] payments=${rows.length} alreadyKeyed=${plan.alreadyKeyed} ` +
      `noReceipt=${plan.noReceipt} needKey=${plan.toKey.length} conflicting=${plan.conflicting.length} ` +
      Object.entries(counts).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`).join(' ') + '\n',
  );
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[receipt-number-keys] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
