/// <reference types="node" />
/**
 * FIN-9.9 — draft invoice hygiene: per school, how many drafts and how old.
 *
 * §14.1 found 1,281 of the internal-dev tenant's 1,667 invoices were drafts.
 * A draft posts nothing, so it is never in a balance. But it crowds every
 * invoice list, holds its billing-period claim (and an agreement draft holds
 * its term lock), and bulk generation can leave many behind. This report is
 * what an owner and a school look at before `bulk-cancel-drafts`
 * (docs/operations/finance-draft-hygiene.md).
 *
 * Read-only: no writes. `--tenant` is required, there is no all-tenants
 * mode, and the invoices are read with one Query on the tenant's `INVOICE#`
 * prefix. Age is days since `createdAt`, which is the clock bulk-cancel-drafts
 * uses for `olderThanDays`.
 *
 * Usage:
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/finance-draft-invoice-report.ts \
 *     --table edforge-finance-basic --region ap-south-1 --tenant <tenantId> [--as-of YYYY-MM-DD]
 *
 * Output: CSV on stdout, one row per school plus a TOTAL row, with counts
 * and amounts only. It names schools by id: keep it in
 * ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}; a sanitised summary (counts
 * only) may go in docs/deploys/INDEX.md. Exit 0, or 1 on a runtime failure.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { round2 } from '../../server/lib/finance-reconciliation/reconcile';
import { parseTenantArgs } from './finance-remediate-cancelled-invoices';

export interface Args {
  table: string;
  region: string;
  tenant: string;
  asOf: string;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function parseArgs(argv: string[], today: () => string = () => new Date().toISOString().slice(0, 10)): Args {
  if (argv.includes('--apply')) throw new Error('This report is read-only: there is no --apply');
  const { get, table, region, tenant } = parseTenantArgs(argv);
  const asOf = get('--as-of') ?? today();
  if (!DAY.test(asOf) || Number.isNaN(Date.parse(asOf))) throw new Error('--as-of must be YYYY-MM-DD');
  return { table, region, tenant, asOf };
}

export interface DraftRow {
  invoiceId: string;
  schoolId: string;
  status: string;
  createdAt?: string;
  academicYear?: string;
  grandTotal?: number;
  agreementChainId?: string;
}

/** Upper bounds in days, inclusive; the last bucket is open. */
export const BUCKETS = [
  { label: 'age_0_30', max: 30 },
  { label: 'age_31_90', max: 90 },
  { label: 'age_91_180', max: 180 },
  { label: 'age_181_365', max: 365 },
  { label: 'age_over_365', max: Infinity },
] as const;

export interface SchoolDrafts {
  schoolId: string;
  invoices: number;
  drafts: number;
  buckets: Record<(typeof BUCKETS)[number]['label'] | 'age_unknown', number>;
  oldestCreatedAt?: string;
  agreementDrafts: number;
  draftTotal: number;
  byAcademicYear: Record<string, number>;
}

const emptyBuckets = (): SchoolDrafts['buckets'] =>
  ({ ...Object.fromEntries(BUCKETS.map((b) => [b.label, 0])), age_unknown: 0 }) as SchoolDrafts['buckets'];

export function ageInDays(createdAt: string | undefined, asOf: string): number | undefined {
  if (!createdAt || Number.isNaN(Date.parse(createdAt))) return undefined;
  return Math.max(0, Math.floor((Date.parse(`${asOf}T23:59:59.999Z`) - Date.parse(createdAt)) / 86_400_000));
}

export function summarise(invoices: DraftRow[], asOf: string): SchoolDrafts[] {
  const bySchool = new Map<string, SchoolDrafts>();
  for (const inv of invoices) {
    const s = bySchool.get(inv.schoolId) ?? {
      schoolId: inv.schoolId, invoices: 0, drafts: 0, buckets: emptyBuckets(), agreementDrafts: 0, draftTotal: 0, byAcademicYear: {},
    };
    bySchool.set(inv.schoolId, s);
    s.invoices += 1;
    if (inv.status !== 'draft') continue;
    s.drafts += 1;
    const age = ageInDays(inv.createdAt, asOf);
    const bucket = age === undefined ? 'age_unknown' : BUCKETS.find((b) => age <= b.max)!.label;
    s.buckets[bucket] += 1;
    if (inv.createdAt && (!s.oldestCreatedAt || inv.createdAt < s.oldestCreatedAt)) s.oldestCreatedAt = inv.createdAt;
    if (inv.agreementChainId) s.agreementDrafts += 1;
    s.draftTotal = round2(s.draftTotal + (inv.grandTotal ?? 0));
    const year = inv.academicYear ?? 'unknown';
    s.byAcademicYear[year] = (s.byAcademicYear[year] ?? 0) + 1;
  }
  return [...bySchool.values()].sort((a, b) => b.drafts - a.drafts || a.schoolId.localeCompare(b.schoolId));
}

export function total(schools: SchoolDrafts[]): SchoolDrafts {
  const t: SchoolDrafts = { schoolId: 'TOTAL', invoices: 0, drafts: 0, buckets: emptyBuckets(), agreementDrafts: 0, draftTotal: 0, byAcademicYear: {} };
  for (const s of schools) {
    t.invoices += s.invoices;
    t.drafts += s.drafts;
    t.agreementDrafts += s.agreementDrafts;
    t.draftTotal = round2(t.draftTotal + s.draftTotal);
    for (const [k, n] of Object.entries(s.buckets)) t.buckets[k as keyof SchoolDrafts['buckets']] += n;
    for (const [y, n] of Object.entries(s.byAcademicYear)) t.byAcademicYear[y] = (t.byAcademicYear[y] ?? 0) + n;
    if (s.oldestCreatedAt && (!t.oldestCreatedAt || s.oldestCreatedAt < t.oldestCreatedAt)) t.oldestCreatedAt = s.oldestCreatedAt;
  }
  return t;
}

export const CSV_HEADER = [
  'schoolId', 'invoices', 'drafts', 'draftShare', ...BUCKETS.map((b) => b.label), 'age_unknown',
  'oldestCreatedAt', 'agreementDrafts', 'draftTotal', 'byAcademicYear',
].join(',');

export function toCsv(s: SchoolDrafts): string {
  const share = s.invoices ? `${Math.round((s.drafts / s.invoices) * 1000) / 10}%` : '';
  const years = Object.entries(s.byAcademicYear).sort(([a], [b]) => a.localeCompare(b)).map(([y, n]) => `${y}:${n}`).join(';');
  return [
    s.schoolId, s.invoices, s.drafts, share, ...BUCKETS.map((b) => s.buckets[b.label]), s.buckets.age_unknown,
    s.oldestCreatedAt ?? '', s.agreementDrafts, s.draftTotal, years,
  ].join(',');
}

const PROJECTION = 'invoiceId, schoolId, #status, createdAt, academicYear, grandTotal, agreementChainId, entityType';

export async function readInvoices(doc: Pick<DynamoDBDocumentClient, 'send'>, table: string, tenant: string): Promise<DraftRow[]> {
  const out: DraftRow[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(new QueryCommand({
      TableName: table,
      KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
      FilterExpression: 'entityType = :invoice',
      ProjectionExpression: PROJECTION,
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':t': tenant, ':p': 'INVOICE#', ':invoice': 'INVOICE' },
      ExclusiveStartKey: startKey,
    }));
    out.push(...((page.Items ?? []) as DraftRow[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return out;
}

export async function run(doc: Pick<DynamoDBDocumentClient, 'send'>, args: Args, out: (line: string) => void): Promise<SchoolDrafts> {
  const schools = summarise(await readInvoices(doc, args.table, args.tenant), args.asOf);
  out(CSV_HEADER);
  for (const s of schools) out(toCsv(s));
  const t = total(schools);
  out(toCsv(t));
  return t;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  process.stderr.write(`[draft-report] table=${args.table} region=${args.region} scope=tenant asOf=${args.asOf} (read-only)\n`);
  const t = await run(doc, args, (l) => console.log(l));
  process.stderr.write(`[draft-report] drafts=${t.drafts} of invoices=${t.invoices}; over 90 days=${t.buckets.age_91_180 + t.buckets.age_181_365 + t.buckets.age_over_365}\n`);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[draft-report] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
