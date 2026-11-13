/// <reference types="node" />
/**
 * FIN-2.19 — claim the invoice numbers of invoices written before FIN-2.18,
 * and report invoice numbers that are not unique.
 *
 * FIN-2.18 writes an `INVOICE_NUMBER#<schoolId>#<number>` row before each new
 * invoice; its existence is what refuses a second invoice with the same
 * number at a school. Older invoices have no such row. This script writes
 * one for each, so the uniqueness check covers every number already printed.
 *
 * What it reads, per tenant: INVOICE rows and INVOICE_NUMBER claim rows.
 * What it writes (only with --apply): a claim row for an invoice number that
 * is held by exactly one invoice and has no claim. Each write is conditional
 * on the claim still being absent, so a re-run, or a claim the service wrote
 * mid-run, is skipped. Nothing else is written or deleted.
 *
 * What it reports, and leaves for the owner:
 *   DUPLICATE_INVOICE_NUMBER  two or more invoices at one school share a
 *                         number. No claim is written for that number: which
 *                         invoice keeps it is an owner decision. The same
 *                         check runs in finance-balance-reconciliation.ts.
 *   CLAIM_MISMATCH        a claim names an invoice that does not hold the
 *                         number, while another invoice does.
 *   ORPHAN_CLAIM          a claim whose invoice does not exist. FIN-2.18
 *                         claims the number before it writes the invoice, so
 *                         an invoice write that then fails (an agreement
 *                         conflict, say) leaves one. Harmless: the number is
 *                         simply never reissued. Listed for information only.
 *
 * Usage (dry run — the default; writes nothing):
 *   npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/finance-backfill-invoice-number-claims.ts \
 *     --table edforge-finance-basic --region ap-south-1 --tenant <tenantId>
 *
 * Flags:
 *   --tenant <id>    Query one tenant's partition (required unless --all-tenants).
 *   --all-tenants    Scan the whole pooled table, deliberately.
 *   --apply          Write the claims. Without it, nothing is written.
 *   --limit N        Write at most N claims this run (resume by re-running).
 *
 * Output: CSV on stdout (claims and findings), summary on stderr. It carries
 * tenant and invoice identifiers: tee it to a private path such as
 * ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys} and never commit it.
 * Exit 0 = no duplicates or mismatches; 2 = some found (listed); 1 = runtime
 * failure.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import { EntityKeyBuilder } from '../../server/application/microservices/finance/src/common/entities/base.entity';

export const BACKFILL_ACTOR = 'backfill-fin-2-19';

export interface InvoiceNumberRow {
  tenantId: string;
  entityKey?: string;
  invoiceId: string;
  invoiceNumber?: string;
  schoolId: string;
  status?: string;
  isActive?: boolean;
  createdAt?: string;
}

export interface ClaimRow {
  tenantId: string;
  entityKey: string;
  invoiceId?: string;
}

export interface DuplicateGroup<T extends InvoiceNumberRow = InvoiceNumberRow> {
  tenantId: string;
  schoolId: string;
  invoiceNumber: string;
  invoices: T[];
}

const groupKey = (tenantId: string, entityKey: string) => `${tenantId}|${entityKey}`;

export function claimKeyOf(inv: Pick<InvoiceNumberRow, 'schoolId' | 'invoiceNumber'>): string | undefined {
  if (!inv.invoiceNumber || !inv.schoolId) return undefined;
  return EntityKeyBuilder.invoiceNumber(inv.schoolId, inv.invoiceNumber);
}

/** Invoice numbers held by more than one invoice at the same school, oldest invoice first. */
export function findDuplicateInvoiceNumbers<T extends InvoiceNumberRow>(invoices: T[]): DuplicateGroup<T>[] {
  const groups = new Map<string, T[]>();
  for (const inv of invoices) {
    const key = claimKeyOf(inv);
    if (!key) continue;
    const k = groupKey(inv.tenantId, key);
    groups.set(k, [...(groups.get(k) ?? []), inv]);
  }
  const out: DuplicateGroup<T>[] = [];
  for (const rows of groups.values()) {
    if (rows.length < 2) continue;
    const sorted = [...rows].sort(
      (a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.invoiceId.localeCompare(b.invoiceId),
    );
    out.push({ tenantId: sorted[0].tenantId, schoolId: sorted[0].schoolId, invoiceNumber: sorted[0].invoiceNumber!, invoices: sorted });
  }
  return out.sort((a, b) => `${a.tenantId}${a.schoolId}${a.invoiceNumber}`.localeCompare(`${b.tenantId}${b.schoolId}${b.invoiceNumber}`));
}

export interface PlannedClaim {
  tenantId: string;
  entityKey: string;
  schoolId: string;
  invoiceNumber: string;
  invoiceId: string;
  createdAt?: string;
}

export interface Mismatch {
  tenantId: string;
  entityKey: string;
  claimedInvoiceId?: string;
  holder: InvoiceNumberRow;
}

export interface ClaimPlan {
  toClaim: PlannedClaim[];
  alreadyClaimed: number;
  duplicates: DuplicateGroup[];
  mismatches: Mismatch[];
  orphans: ClaimRow[];
}

export function planClaims(invoices: InvoiceNumberRow[], claims: ClaimRow[]): ClaimPlan {
  const duplicates = findDuplicateInvoiceNumbers(invoices);
  const duplicated = new Set(
    duplicates.map((d) => groupKey(d.tenantId, EntityKeyBuilder.invoiceNumber(d.schoolId, d.invoiceNumber))),
  );
  const claimByKey = new Map(claims.map((c) => [groupKey(c.tenantId, c.entityKey), c]));
  const holders = new Map<string, InvoiceNumberRow[]>();
  for (const inv of invoices) {
    const key = claimKeyOf(inv);
    if (!key) continue;
    const k = groupKey(inv.tenantId, key);
    holders.set(k, [...(holders.get(k) ?? []), inv]);
  }

  const plan: ClaimPlan = { toClaim: [], alreadyClaimed: 0, duplicates, mismatches: [], orphans: [] };
  for (const [k, [holder]] of holders) {
    if (duplicated.has(k)) continue;
    const claim = claimByKey.get(k);
    if (!claim) {
      plan.toClaim.push({
        tenantId: holder.tenantId,
        entityKey: claimKeyOf(holder)!,
        schoolId: holder.schoolId,
        invoiceNumber: holder.invoiceNumber!,
        invoiceId: holder.invoiceId,
        createdAt: holder.createdAt,
      });
    } else if (claim.invoiceId === holder.invoiceId) {
      plan.alreadyClaimed += 1;
    } else {
      plan.mismatches.push({ tenantId: holder.tenantId, entityKey: claim.entityKey, claimedInvoiceId: claim.invoiceId, holder });
    }
  }
  for (const [k, claim] of claimByKey) {
    if (!holders.has(k)) plan.orphans.push(claim);
  }
  return plan;
}

export function buildClaimPut(table: string, p: PlannedClaim, now: string): ConstructorParameters<typeof PutCommand>[0] {
  return {
    TableName: table,
    Item: {
      tenantId: p.tenantId,
      entityKey: p.entityKey,
      entityType: 'INVOICE_NUMBER',
      invoiceId: p.invoiceId,
      createdAt: p.createdAt ?? now,
      createdBy: BACKFILL_ACTOR,
    },
    ConditionExpression: 'attribute_not_exists(entityKey)',
  };
}

export type ClaimOutcome = 'would_write' | 'written' | 'skipped_exists' | 'not_attempted_limit';

export async function claimOne(
  doc: Pick<DynamoDBDocumentClient, 'send'>,
  table: string,
  p: PlannedClaim,
  now: string,
): Promise<ClaimOutcome> {
  try {
    await doc.send(new PutCommand(buildClaimPut(table, p, now)));
    return 'written';
  } catch (err) {
    if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') return 'skipped_exists';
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

export async function loadRows(
  doc: Pick<DynamoDBDocumentClient, 'send'>,
  args: Pick<Args, 'table' | 'tenant'>,
): Promise<{ invoices: InvoiceNumberRow[]; claims: ClaimRow[] }> {
  const invoices: InvoiceNumberRow[] = [];
  const claims: ClaimRow[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const common = {
      TableName: args.table,
      // Exact entityType match: other rows share the INVOICE prefix.
      FilterExpression: 'entityType IN (:invoice, :claim)',
      ProjectionExpression: 'tenantId, entityKey, entityType, invoiceId, invoiceNumber, schoolId, #status, isActive, createdAt',
      ExpressionAttributeNames: { '#status': 'status' },
      ExclusiveStartKey: startKey,
    };
    const types = { ':invoice': 'INVOICE', ':claim': 'INVOICE_NUMBER' };
    const page = args.tenant
      ? await doc.send(new QueryCommand({
          ...common,
          KeyConditionExpression: 'tenantId = :tenant',
          ExpressionAttributeValues: { ':tenant': args.tenant, ...types },
        }))
      : await doc.send(new ScanCommand({ ...common, ExpressionAttributeValues: types }));
    for (const item of page.Items ?? []) {
      if (item.entityType === 'INVOICE_NUMBER') claims.push(item as ClaimRow);
      else invoices.push(item as InvoiceNumberRow);
    }
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return { invoices, claims };
}

function csvCell(v: string | number | undefined): string {
  const s = v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const csv = (cells: (string | number | undefined)[]) => cells.map(csvCell).join(',');

export const CSV_HEADER = 'kind,tenantId,schoolId,invoiceNumber,invoiceId,detail,outcome';

const describeInvoice = (inv: InvoiceNumberRow) =>
  `${inv.invoiceId} (${inv.status ?? 'unknown'}${inv.isActive === false ? ', deleted' : ''}, created ${inv.createdAt ?? 'unknown'})`;

export function findingsCsv(plan: ClaimPlan): string[] {
  const lines: string[] = [];
  for (const d of plan.duplicates) {
    for (const inv of d.invoices) {
      lines.push(csv([
        'DUPLICATE_INVOICE_NUMBER', d.tenantId, d.schoolId, d.invoiceNumber, inv.invoiceId,
        `${d.invoices.length} invoices share this number: ${d.invoices.map(describeInvoice).join('; ')}`, 'report',
      ]));
    }
  }
  for (const m of plan.mismatches) {
    lines.push(csv([
      'CLAIM_MISMATCH', m.tenantId, m.holder.schoolId, m.holder.invoiceNumber, m.holder.invoiceId,
      `the claim names ${m.claimedInvoiceId ?? 'no invoice'}, but ${describeInvoice(m.holder)} holds the number`, 'report',
    ]));
  }
  for (const o of plan.orphans) {
    lines.push(csv(['ORPHAN_CLAIM', o.tenantId, undefined, o.entityKey, o.invoiceId, 'no invoice holds this claimed number; it is never reissued', 'info']));
  }
  return lines;
}

export function claimCsv(p: PlannedClaim, outcome: ClaimOutcome): string {
  return csv(['CLAIM', p.tenantId, p.schoolId, p.invoiceNumber, p.invoiceId, 'unique number with no claim', outcome]);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  process.stderr.write(
    `[invoice-number-claims] table=${args.table} region=${args.region} ` +
      `scope=${args.tenant ? 'tenant' : 'all-tenants'} mode=${args.apply ? 'APPLY' : 'dry-run'}\n`,
  );

  const { invoices, claims } = await loadRows(doc, args);
  const plan = planClaims(invoices, claims);
  const counts: Record<ClaimOutcome, number> = { would_write: 0, written: 0, skipped_exists: 0, not_attempted_limit: 0 };
  const now = new Date().toISOString();

  console.log(CSV_HEADER);
  let attempted = 0;
  for (const p of plan.toClaim) {
    let outcome: ClaimOutcome;
    if (!args.apply) outcome = 'would_write';
    else if (attempted >= args.limit) outcome = 'not_attempted_limit';
    else {
      attempted += 1;
      outcome = await claimOne(doc, args.table, p, now);
    }
    counts[outcome] += 1;
    console.log(claimCsv(p, outcome));
  }
  for (const line of findingsCsv(plan)) console.log(line);

  process.stderr.write(
    `[invoice-number-claims] invoices=${invoices.length} claims=${claims.length} ` +
      `alreadyClaimed=${plan.alreadyClaimed} needClaim=${plan.toClaim.length} ` +
      Object.entries(counts).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`).join(' ') + '\n' +
      `[invoice-number-claims] DUPLICATE_INVOICE_NUMBER=${plan.duplicates.length} ` +
      `CLAIM_MISMATCH=${plan.mismatches.length} ORPHAN_CLAIM=${plan.orphans.length} (info)\n`,
  );
  process.exit(plan.duplicates.length || plan.mismatches.length ? 2 : 0);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[invoice-number-claims] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
