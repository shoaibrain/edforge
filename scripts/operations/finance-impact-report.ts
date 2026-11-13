/// <reference types="node" />
/**
 * Finance impact report — which of one tenant's records the audit findings
 * have already touched (FIN-0.9, docs/finance/FINANCE_PRODUCTION_READINESS_PLAN.md).
 *
 * The audit proved each finding on test data. This counts, per finding, the
 * real rows that carry its mark, so each can be given an owner disposition
 * before the fix ships:
 *
 *   F-01  REFUND_REOPENED          a refunded payment whose invoice is live and owes money again
 *   F-04  OPENING_REVISION_CREDIT  a downward previous-balance revision posted as a credit
 *                                  (it counts as "paid" in totalPaid)
 *   F-06  INVALID_PAID_AT          a payment whose paidAt is not a date, or lies after today
 *   F-09  SIBLING_OVER_PRORATE     an enrollment invoice line on a pro-rate fee whose discount
 *                                  was replaced by a sibling rule
 *   F-18  CANCELLED_WITH_PAYMENTS  a cancelled or written-off invoice that still holds payments
 *   F-19  MULTI_SCHOOL_STUDENT     a student with billing accounts at more than one school
 *   F-05  SUB_PAISA_AMOUNT         a stored money figure finer than one paisa
 *   §3    UNSUPPORTED_DISCOUNT_RULE  a discount rule whose condition invoice generation never
 *                                  applies (anything but sibling; refused for new rules, FIN-2.21)
 *
 * A row here is a candidate, not a verdict: F-01 also matches a refund the
 * school meant as "money back, still owed", and F-19 a student who really
 * moved schools. That is what the disposition column is for.
 *
 * Usage (read-only — makes NO writes, and Queries one tenant's partition; it never Scans):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/finance-impact-report.ts \
 *     --table edforge-finance-basic --region <region> --tenant <tenantId> \
 *     [--time-zone Asia/Kathmandu] [--today YYYY-MM-DD]
 *
 * Output: CSV of candidate rows on stdout, counts per finding on stderr.
 * Exit 0 none found, 2 candidates found, 1 runtime error. The CSV carries
 * tenant, student and invoice identifiers: keep it in a private path such as
 * ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}, never in the repository,
 * and record only sanitised counts (docs/deploys/INDEX.md rules). Running it
 * against a pilot tenant needs the owner's approval.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';

export type Finding =
  | 'REFUND_REOPENED'
  | 'OPENING_REVISION_CREDIT'
  | 'INVALID_PAID_AT'
  | 'SIBLING_OVER_PRORATE'
  | 'CANCELLED_WITH_PAYMENTS'
  | 'MULTI_SCHOOL_STUDENT'
  | 'SUB_PAISA_AMOUNT'
  | 'UNSUPPORTED_DISCOUNT_RULE';

export const FINDING_REF: Record<Finding, string> = {
  REFUND_REOPENED: 'F-01',
  OPENING_REVISION_CREDIT: 'F-04',
  INVALID_PAID_AT: 'F-06',
  SIBLING_OVER_PRORATE: 'F-09',
  CANCELLED_WITH_PAYMENTS: 'F-18',
  MULTI_SCHOOL_STUDENT: 'F-19',
  SUB_PAISA_AMOUNT: 'F-05',
  UNSUPPORTED_DISCOUNT_RULE: 'audit-3',
};

export interface Candidate {
  finding: Finding;
  /** The row to look at: invoice, payment, ledger entry or account id. */
  recordId: string;
  schoolId?: string;
  studentId?: string;
  /** The money involved, in rupees. */
  amount?: number;
  detail: string;
}

type Row = Record<string, any>;

export interface Rows {
  accounts: Row[];
  invoices: Row[];
  ledger: Row[];
  payments: Row[];
  feeStructures: Row[];
  discountRules: Row[];
}

const LIVE = new Set(['issued', 'partially_paid', 'overdue']);
const DEAD = new Set(['cancelled', 'written_off']);

/** True when n is a whole number of paisa (float noise from `x * 100` tolerated). */
export function isWholePaisa(n: unknown): boolean {
  if (typeof n !== 'number' || !Number.isFinite(n)) return true;
  const scaled = Number((n * 100).toPrecision(12));
  return Number.isInteger(scaled);
}

const completedRefunds = (p: Row): number =>
  (p.refunds ?? []).reduce((s: number, r: Row) => s + (r.status === 'completed' ? r.amount ?? 0 : 0), 0);

export function refundReopened(rows: Rows): Candidate[] {
  const invoices = new Map(rows.invoices.map((i) => [i.invoiceId, i]));
  const out: Candidate[] = [];
  for (const p of rows.payments) {
    const refunded = completedRefunds(p);
    if (refunded <= 0 || !p.invoiceId) continue;
    const inv = invoices.get(p.invoiceId);
    if (!inv || !LIVE.has(inv.status) || !(inv.amountDue > 0)) continue;
    out.push({
      finding: 'REFUND_REOPENED',
      recordId: p.paymentId,
      schoolId: p.schoolId,
      studentId: inv.studentId,
      amount: Math.min(refunded, inv.amountDue),
      detail: `refunded ${refunded} of payment ${p.receiptNumber ?? p.paymentId}; ${inv.invoiceNumber ?? inv.invoiceId} is ${inv.status} with ${inv.amountDue} due`,
    });
  }
  return out;
}

export function openingRevisionCredit(rows: Rows): Candidate[] {
  const accounts = new Map(rows.accounts.map((a) => [a.accountId, a]));
  return rows.ledger
    .filter(
      (e) =>
        e.entryType === 'adjustment' &&
        typeof e.referenceId === 'string' &&
        e.referenceId.startsWith('OPENING#') &&
        (e.credit ?? 0) > 0,
    )
    .map((e) => {
      const a = accounts.get(e.studentAccountId);
      return {
        finding: 'OPENING_REVISION_CREDIT' as const,
        recordId: e.entryId,
        schoolId: a?.schoolId,
        studentId: a?.studentId,
        amount: e.credit,
        detail: `previous balance revised down by ${e.credit}, posted as a credit and so counted in totalPaid`,
      };
    });
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}/;

export function invalidPaidAt(rows: Rows, today: string): Candidate[] {
  const out: Candidate[] = [];
  for (const p of rows.payments) {
    const paidAt = p.paidAt;
    if (paidAt === undefined || paidAt === null) continue;
    const valid = typeof paidAt === 'string' && ISO_DATE.test(paidAt) && !Number.isNaN(Date.parse(paidAt));
    const day = valid ? paidAt.slice(0, 10) : undefined;
    if (valid && day! <= today) continue;
    out.push({
      finding: 'INVALID_PAID_AT',
      recordId: p.paymentId,
      schoolId: p.schoolId,
      studentId: p.studentId ?? undefined,
      amount: p.amount,
      detail: valid
        ? `paidAt ${paidAt} is after today (${today}); status ${p.status}`
        : `paidAt ${JSON.stringify(paidAt)} is not a date; status ${p.status}`,
    });
  }
  return out;
}

export function siblingOverProrate(rows: Rows): Candidate[] {
  const proRate = new Set(rows.feeStructures.filter((f) => f.proRateOnMidTermEntry).map((f) => f.feeStructureId));
  const out: Candidate[] = [];
  for (const inv of rows.invoices) {
    if (!inv.enrollmentId || inv.status === 'draft') continue;
    for (const li of inv.lineItems ?? []) {
      if (!proRate.has(li.feeStructureId)) continue;
      if (typeof li.discountReason !== 'string' || !li.discountReason.startsWith('sibling_discount:')) continue;
      // Since FIN-2.4 the rule keeps the pro-rate beside it and records it; only older lines lost it.
      if ((li.proRateDiscount ?? 0) > 0) continue;
      out.push({
        finding: 'SIBLING_OVER_PRORATE',
        recordId: inv.invoiceId,
        schoolId: inv.schoolId,
        studentId: inv.studentId,
        amount: li.total,
        detail: `${inv.invoiceNumber ?? inv.invoiceId} line "${li.description}" billed ${li.total} with ${li.discountReason}; the pro-rate discount was replaced`,
      });
    }
  }
  return out;
}

export function cancelledWithPayments(rows: Rows): Candidate[] {
  return rows.invoices
    .filter((i) => DEAD.has(i.status) && (i.amountPaid ?? 0) > 0)
    .map((i) => ({
      finding: 'CANCELLED_WITH_PAYMENTS' as const,
      recordId: i.invoiceId,
      schoolId: i.schoolId,
      studentId: i.studentId,
      amount: i.amountPaid,
      detail: `${i.invoiceNumber ?? i.invoiceId} is ${i.status} and still holds ${i.amountPaid} paid`,
    }));
}

export function multiSchoolStudents(rows: Rows): Candidate[] {
  const schools = new Map<string, Set<string>>();
  for (const a of rows.accounts) {
    const set = schools.get(a.studentId) ?? new Set<string>();
    set.add(a.schoolId);
    schools.set(a.studentId, set);
  }
  return [...schools]
    .filter(([, set]) => set.size > 1)
    .map(([studentId, set]) => ({
      finding: 'MULTI_SCHOOL_STUDENT' as const,
      recordId: studentId,
      studentId,
      detail: `billing accounts at ${set.size} schools: ${[...set].sort().join(' ')}`,
    }));
}

const MONEY_FIELDS: Array<[keyof Rows, string, string[]]> = [
  ['accounts', 'accountId', ['balance', 'totalPaid', 'openingBalance', 'openingBalanceSettled']],
  ['invoices', 'invoiceId', ['grandTotal', 'subtotal', 'amountPaid', 'amountDue']],
  ['ledger', 'entryId', ['debit', 'credit', 'balance']],
  ['payments', 'paymentId', ['amount']],
];

export function subPaisaAmounts(rows: Rows): Candidate[] {
  const out: Candidate[] = [];
  for (const [bucket, idField, fields] of MONEY_FIELDS) {
    for (const row of rows[bucket]) {
      const bad = fields.filter((f) => !isWholePaisa(row[f]));
      if (bad.length === 0) continue;
      out.push({
        finding: 'SUB_PAISA_AMOUNT',
        recordId: row[idField],
        schoolId: row.schoolId,
        studentId: row.studentId ?? undefined,
        detail: `${bucket}: ${bad.map((f) => `${f}=${row[f]}`).join(' ')}`,
      });
    }
  }
  return out;
}

export function unsupportedDiscountRules(rows: Rows): Candidate[] {
  return rows.discountRules
    .filter((r) => r.isActive !== false && r.condition?.type && r.condition.type !== 'sibling')
    .map((r) => ({
      finding: 'UNSUPPORTED_DISCOUNT_RULE' as const,
      recordId: r.discountRuleId,
      schoolId: r.schoolId,
      detail: `"${r.name}" (${r.condition.type}) is stored but never applied by invoice generation`,
    }));
}

export function impactReport(rows: Rows, today: string): Candidate[] {
  return [
    ...refundReopened(rows),
    ...openingRevisionCredit(rows),
    ...invalidPaidAt(rows, today),
    ...siblingOverProrate(rows),
    ...cancelledWithPayments(rows),
    ...multiSchoolStudents(rows),
    ...subPaisaAmounts(rows),
    ...unsupportedDiscountRules(rows),
  ];
}

export function summarize(candidates: Candidate[]): Record<Finding, number> {
  const counts = Object.fromEntries(Object.keys(FINDING_REF).map((f) => [f, 0])) as Record<Finding, number>;
  for (const c of candidates) counts[c.finding]++;
  return counts;
}

export function csvRow(values: (string | number | undefined)[]): string {
  return values
    .map((v) => {
      const s = v === undefined || v === null ? '' : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    })
    .join(',');
}

export const CSV_HEADER = ['finding', 'ref', 'recordId', 'schoolId', 'studentId', 'amount', 'detail', 'disposition'];

export function candidateToCsv(c: Candidate): string {
  return csvRow([c.finding, FINDING_REF[c.finding], c.recordId, c.schoolId, c.studentId, c.amount, c.detail, '']);
}

/** The calendar day in a time zone, as YYYY-MM-DD. */
export function todayIn(timeZone: string, now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export interface Args {
  table: string;
  region: string;
  tenant: string;
  today: string;
}

export function parseArgs(argv: string[], now = new Date()): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const table = get('--table');
  const region = get('--region');
  const tenant = get('--tenant');
  if (!table) throw new Error('Missing required arg: --table');
  if (!region) throw new Error('Missing required arg: --region');
  // One tenant, always: this report never scans the pooled table.
  if (!tenant) throw new Error('Missing required arg: --tenant');
  if (argv.includes('--all-tenants')) throw new Error('--all-tenants is not supported: run it per tenant');
  const today = get('--today') ?? todayIn(get('--time-zone') ?? 'Asia/Kathmandu', now);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error('--today must be YYYY-MM-DD');
  return { table, region, tenant, today };
}

const BUCKET_BY_TYPE: Record<string, keyof Rows> = {
  BILLING_ACCOUNT: 'accounts',
  INVOICE: 'invoices',
  LEDGER_ENTRY: 'ledger',
  PAYMENT: 'payments',
  FEE_STRUCTURE: 'feeStructures',
  DISCOUNT_RULE: 'discountRules',
};

export async function loadRows(doc: DynamoDBDocumentClient, args: Args): Promise<Rows> {
  const rows: Rows = { accounts: [], invoices: [], ledger: [], payments: [], feeStructures: [], discountRules: [] };
  const types = Object.keys(BUCKET_BY_TYPE);
  // Exact entityType match: BILLING_ACCOUNT_LOOKUP rows would join a prefix match.
  const filter = `entityType IN (${types.map((_, i) => `:t${i}`).join(', ')})`;
  const typeValues = Object.fromEntries(types.map((t, i) => [`:t${i}`, t]));
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(
      new QueryCommand({
        TableName: args.table,
        KeyConditionExpression: 'tenantId = :tenant',
        FilterExpression: filter,
        ExpressionAttributeValues: { ':tenant': args.tenant, ...typeValues },
        ExclusiveStartKey: startKey,
      }),
    );
    for (const item of page.Items ?? []) {
      const bucket = BUCKET_BY_TYPE[item.entityType as string];
      if (bucket) rows[bucket].push(item);
    }
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return rows;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  process.stderr.write(`[impact-report] table=${args.table} region=${args.region} today=${args.today}\n`);

  const rows = await loadRows(doc, args);
  const candidates = impactReport(rows, args.today);

  console.log(csvRow(CSV_HEADER));
  for (const c of candidates) console.log(candidateToCsv(c));

  const counts = summarize(candidates);
  process.stderr.write(
    `[impact-report] accounts=${rows.accounts.length} invoices=${rows.invoices.length} ` +
      `ledgerEntries=${rows.ledger.length} payments=${rows.payments.length} feeStructures=${rows.feeStructures.length}\n` +
      (Object.keys(counts) as Finding[]).map((f) => `[impact-report] ${FINDING_REF[f]} ${f}=${counts[f]}`).join('\n') +
      '\n',
  );
  process.exit(candidates.length === 0 ? 0 : 2);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[impact-report] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
