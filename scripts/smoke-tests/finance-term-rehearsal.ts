/// <reference types="node" />
/**
 * Finance term rehearsal (FIN-10.1, FIN-10.2): one term's money, end to end,
 * with the books reconciled after every step.
 *
 *   setup        two fee structures for the term, labelled with the run id
 *   bulk bill    one bulk-generate for the rehearsal students, then issue the drafts
 *   collect      a cash payment, a cheque, and one family payment across two students
 *   corrections  a charge adjustment, a refund in each mode (return_money,
 *                price_reduced), a void, a write-off, an opening balance set and
 *                revised downward (with the history confirmation and a note)
 *   statements   every rehearsal student's statement, generated twice
 *
 * After every step `reconcile()` (scripts/operations/finance-balance-reconciliation.ts)
 * runs over the rehearsal students' rows and any violation fails the run, as
 * does a balance that did not move by the step's amount. From the corrections
 * on, every step also checks each student's statement: the Sprint 8 breakdown
 * identities, the closing balance against the account, and that a
 * regenerated statement gives the same figures.
 *
 * Roles. Concessions (adjustment, price-reduced refund, write-off) need a
 * Principal or a TenantAdmin (APPROVER_REQUIRED): they run as the TenantAdmin,
 * and the write-off as the Principal (skipped loudly without PRINCIPAL_TOKEN).
 * Each token's role claim must match the role it is passed as. With
 * ACCOUNTANT_TOKEN set, each concession is first tried as the Accountant and
 * must be refused with 403 APPROVER_REQUIRED. A step that needs a role whose
 * token is missing is skipped loudly (test users: #826); REQUIRE_SECOND_ROLES=1
 * makes that a failure. Steps that need FINANCE_CHARGE_ADJUSTMENTS_ENABLED are
 * skipped loudly while it is off (REQUIRE_CHARGE_ADJUSTMENTS=1 fails instead).
 * Refund approval (Sprint 7) is not exercised.
 *
 * It writes through the API, like every other finance smoke. The books are read
 * from DynamoDB with Query on the token's tenant partition only, the same read
 * the reconciliation script makes; nothing is written to DynamoDB.
 *
 * Guardrails:
 *   - Tag-gated: the tenant the token belongs to must carry `tenantTag`
 *     internal-dev or internal-dev-rehearsal in its identity METADATA row.
 *     `production`, any other tag, a missing tag or a missing row is refused
 *     before any write. `--confirm <tenant name>` must match METADATA.
 *   - Every optional role token must belong to the same tenant, and carry the
 *     role claim of the role it is passed as.
 *   - Unique per run: every record carries the run label (`REH <runId>`), and a
 *     run id already used at the school is refused, also after cleanup (its
 *     invoices keep the label). A failed run is not resumed; start a new one.
 *   - Every keyed write derives its key from the run id and the step, and is
 *     sent twice: the retry must post nothing (payments, refunds, the
 *     adjustment, the opening balance, bulk-generate).
 *   - Cleanup runs whatever happens: run() records an unexpected error as a
 *     FAIL and still removes the fees.
 *   - At the end the run's fee structures are deleted, or retired when they
 *     were billed (`--keep-fees` leaves them as they are). Invoices and
 *     payments stay, labelled; use students kept for rehearsals, never a
 *     real family.
 *
 * Output: a sanitised summary (counts, totals, pass/fail; no ids, ARNs, emails
 * or hostnames) on stdout, and with `--summary <file>` as JSON too.
 * `--index-entry` prints a docs/deploys/INDEX.md entry built from it.
 *
 * Owner run (internal-dev only, after the human gate; nothing is committed):
 *   export EDFORGE_API_BASE=<api gateway invoke url>
 *   export TENANT_ADMIN_TOKEN=<TenantAdmin ID token>
 *   export PRINCIPAL_TOKEN=<Principal ID token>        # optional
 *   export ACCOUNTANT_TOKEN=<Accountant ID token>      # optional
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/smoke-tests/finance-term-rehearsal.ts \
 *     --school <schoolId> --students <id>,<id>,<id> \
 *     --academic-year <label> --academic-year-id <yearId> \
 *     --confirm <tenant name> [--summary /tmp/edforge-deploys/rehearsal.json] [--index-entry]
 *
 * Locally, the same sequence runs against DynamoDB Local through the real
 * services: server/application/test/integration/finance-term-rehearsal.integration.spec.ts.
 */

import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  loadRows,
  reconcile,
  type AccountRow,
  type CreditNoteRow,
  type InvoiceRow,
  type LedgerRow,
  type PaymentRow,
  type Violation,
} from '../operations/finance-balance-reconciliation';

export const DEV_TAGS: ReadonlySet<string> = new Set(['internal-dev', 'internal-dev-rehearsal']);

// ---------------------------------------------------------------------------
// Guard
// ---------------------------------------------------------------------------

export interface TenantMetadata {
  name?: string;
  tenantTag?: string;
}

/** Refuses anything but an internal-dev tenant whose name the operator typed. */
export function assertRehearsalTenant(metadata: TenantMetadata | undefined, confirm: string | undefined): void {
  if (!metadata) throw new Error('Refusing: the token tenant has no identity METADATA row');
  if (!metadata.tenantTag) throw new Error('Refusing: the tenant has no tenantTag, so it cannot be shown not to be production');
  if (metadata.tenantTag === 'production') throw new Error('Refusing: the tenant is tagged production');
  if (!DEV_TAGS.has(metadata.tenantTag)) {
    throw new Error(`Refusing: tenantTag is '${metadata.tenantTag}'; the rehearsal runs only on internal-dev tenants`);
  }
  if (!confirm || confirm !== metadata.name) {
    throw new Error('Refusing: --confirm must be the tenant name exactly, as stored in METADATA');
  }
}

/** Claims only: the API verifies the signature; this learns the tenant. */
export function tenantOfToken(jwt: string): string {
  const parts = jwt.split('.');
  if (parts.length !== 3) throw new Error('A role token is not a JWT');
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>;
  const tenantId = claims['custom:tenantId'];
  if (typeof tenantId !== 'string' || !tenantId) throw new Error('A role token carries no tenant claim');
  return tenantId;
}

/** The global role claim each token must carry for the role it is passed as. */
export const ROLE_CLAIMS: Readonly<Record<Role, string>> = { admin: 'TenantAdmin', principal: 'TenantUser', accountant: 'TenantUser' };

/**
 * A Principal or Accountant token that is really a TenantAdmin would pass every
 * concession, so the approver checks would prove nothing.
 */
export function assertRoleClaims(tokens: Partial<Record<Role, string>>): void {
  for (const [role, token] of Object.entries(tokens) as [Role, string | undefined][]) {
    if (!token) continue;
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error('A role token is not a JWT');
    const claim = (JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>)['custom:userRole'];
    if (claim !== ROLE_CLAIMS[role]) {
      throw new Error(`Refusing: the ${role} token's role claim is '${String(claim ?? 'missing')}', not ${ROLE_CLAIMS[role]}`);
    }
  }
}

/** Every token must name the same tenant: the guard reads one METADATA row. */
export function assertOneTenant(tokens: Record<string, string | undefined>): string {
  const tenants = new Set<string>();
  for (const token of Object.values(tokens)) if (token) tenants.add(tenantOfToken(token));
  if (tenants.size === 0) throw new Error('TENANT_ADMIN_TOKEN is required');
  if (tenants.size > 1) throw new Error('Refusing: the role tokens belong to different tenants');
  return [...tenants][0];
}

// ---------------------------------------------------------------------------
// Run identity
// ---------------------------------------------------------------------------

const RUN_ID = /^reh-\d{8}-[0-9a-f]{6}$/;

export function newRunId(now: Date = new Date(), entropy: Buffer = randomBytes(3)): string {
  return `reh-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${entropy.toString('hex').slice(0, 6)}`;
}

export function assertRunId(runId: string): void {
  if (!RUN_ID.test(runId)) throw new Error(`Run id '${runId}' is not of the form reh-YYYYMMDD-xxxxxx`);
}

export function runLabel(runId: string): string {
  return `REH ${runId}`;
}

/** A UUID (v5 layout) fixed by run and step: a retried request carries the same key. */
export function stableKey(runId: string, step: string): string {
  const h = createHash('sha256').update(`${runId}:${step}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

// ---------------------------------------------------------------------------
// What the rehearsal talks to
// ---------------------------------------------------------------------------

export type Role = 'admin' | 'principal' | 'accountant';

/** A refusal from the service: status and finance error code. */
export class RehearsalRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
  }
}

export interface FeeStructureInput {
  name: string;
  academicYear: string;
  academicYearId: string;
  feeType: string;
  amount: number;
  frequency: string;
  effectiveFrom: string;
}

export interface BulkGenerateInput {
  studentIds: string[];
  feeStructureIds: string[];
  academicYear: string;
  billingPeriod: string;
  dueDate: string;
  notes: string;
}

export interface BulkGenerateOutput {
  generated: number;
  skipped: number;
  invoiceIds: string[];
  errors: unknown[];
}

export interface InvoiceView {
  id: string;
  studentId: string;
  status: string;
  grandTotal: number;
  amountPaid: number;
  amountDue: number;
  amountCredited?: number;
  billingPeriod?: string;
}

export interface AccountView {
  id: string;
  studentId: string;
  balance: number;
  openingBalance?: number | null;
  openingBalanceRemaining?: number | null;
}

export interface PaymentInput {
  gateway: 'cash' | 'cheque' | 'bank_transfer';
  amount: number;
  invoiceId?: string;
  applications?: Array<{ invoiceId: string; amount: number }>;
  referenceNumber?: string;
  notes: string;
  idempotencyKey: string;
}

export interface PaymentView {
  id: string;
  amount: number;
  status: string;
}

export interface StatementView {
  previousBalance: number;
  periodCharges: number;
  periodPayments: number;
  closingBalance: number;
  grossCharges?: number;
  adjustments?: number;
  writeOffs?: number;
  grossReceipts?: number;
  creditAdjustments?: number;
  voids?: number;
  refunds?: number;
  lines: Array<{ debit: number; credit: number; balance: number }>;
  truncated: boolean;
}

export interface OpeningBalanceInput {
  amount: number;
  asOf: string;
  note: string;
  confirmExistingHistory?: boolean;
}

export interface BooksSnapshot {
  accounts: AccountRow[];
  invoices: InvoiceRow[];
  ledger: LedgerRow[];
  creditNotes: CreditNoteRow[];
  payments: PaymentRow[];
}

export interface RehearsalDriver {
  has(role: Role): boolean;
  listFeeStructureNames(academicYear: string): Promise<string[]>;
  createFeeStructure(input: FeeStructureInput): Promise<{ id: string }>;
  deleteFeeStructure(id: string): Promise<void>;
  retireFeeStructure(id: string): Promise<void>;
  bulkGenerate(input: BulkGenerateInput, idempotencyKey: string): Promise<BulkGenerateOutput>;
  issueInvoices(invoiceIds: string[]): Promise<{ issued: number; failed: number }>;
  listInvoices(studentId: string): Promise<InvoiceView[]>;
  getAccount(studentId: string): Promise<AccountView | undefined>;
  recordPayment(input: PaymentInput): Promise<PaymentView>;
  chargeAdjustmentsEnabled(): Promise<boolean>;
  adjustCharge(as: Role, invoiceId: string, input: { amount: number; reason: string; idempotencyKey: string }): Promise<void>;
  refund(
    as: Role,
    paymentId: string,
    input: { amount: number; reason: string; idempotencyKey: string; mode: 'return_money' | 'price_reduced' },
  ): Promise<void>;
  voidPayment(as: Role, paymentId: string, reason: string): Promise<void>;
  setInvoiceStatus(as: Role, invoiceId: string, status: string, reason: string): Promise<void>;
  setOpeningBalance(as: Role, accountId: string, input: OpeningBalanceInput, idempotencyKey: string): Promise<void>;
  getStatement(accountId: string): Promise<StatementView>;
  /** The tenant's finance rows; the rehearsal scopes them to its students. */
  loadBooks(): Promise<BooksSnapshot>;
}

// ---------------------------------------------------------------------------
// Books
// ---------------------------------------------------------------------------

/** The rows that belong to the rehearsal students at the school, and nothing else. */
export function scopeBooks(books: BooksSnapshot, schoolId: string, studentIds: readonly string[]): BooksSnapshot {
  const students = new Set(studentIds);
  const accounts = books.accounts.filter((a) => a.schoolId === schoolId && students.has(a.studentId));
  const accountIds = new Set(accounts.map((a) => a.accountId));
  const invoices = books.invoices.filter((i) => i.schoolId === schoolId && students.has(i.studentId));
  const invoiceIds = new Set(invoices.map((i) => i.invoiceId));
  return {
    accounts,
    invoices,
    ledger: books.ledger.filter((e) => accountIds.has(e.studentAccountId)),
    creditNotes: books.creditNotes.filter((n) => (n.appliedToInvoices ?? []).some((a) => invoiceIds.has(a.invoiceId))),
    payments: books.payments.filter(
      (p) =>
        p.schoolId === schoolId &&
        ((p.studentId != null && students.has(p.studentId)) ||
          (p.applications ?? []).some(
            (a) =>
              (a.studentId !== undefined && students.has(a.studentId)) ||
              invoiceIds.has((a as { invoiceId?: string }).invoiceId ?? ''),
          )),
    ),
  };
}

export function reconcileScoped(books: BooksSnapshot, schoolId: string, studentIds: readonly string[]): Violation[] {
  const s = scopeBooks(books, schoolId, studentIds);
  return reconcile(s.accounts, s.invoices, s.ledger, s.creditNotes, s.payments);
}

/** Rupees, rounded to the paisa. */
export function money(n: number): number {
  return Math.round(n * 100) / 100;
}

export function sameMoney(a: number, b: number): boolean {
  return Math.abs(money(a) - money(b)) < 0.005;
}

const BREAKDOWN = ['grossCharges', 'adjustments', 'writeOffs', 'grossReceipts', 'creditAdjustments', 'voids', 'refunds'] as const;

/**
 * What is wrong with one statement, given the account's balance today:
 *
 *   periodCharges  = grossCharges + adjustments + writeOffs        (FIN-8.1)
 *   periodPayments = grossReceipts + creditAdjustments + voids + refunds
 *   closingBalance = previousBalance + periodCharges − periodPayments
 *   Σ lines = the period's charges and payments; the last line ends at closing
 *   closingBalance = account.balance (the statement runs through today)
 */
export function statementErrors(st: StatementView, accountBalance: number): string[] {
  const out: string[] = [];
  if (st.truncated) out.push('the statement is truncated');
  const missing = BREAKDOWN.filter((k) => typeof st[k] !== 'number');
  if (missing.length) return [...out, `the statement has no breakdown (${missing.join(', ')}); the server predates FIN-8.1`];
  const b = st as Required<StatementView>;
  if (!sameMoney(st.periodCharges, b.grossCharges + b.adjustments + b.writeOffs)) {
    out.push(`periodCharges ${st.periodCharges} != grossCharges + adjustments + writeOffs ${money(b.grossCharges + b.adjustments + b.writeOffs)}`);
  }
  if (!sameMoney(st.periodPayments, b.grossReceipts + b.creditAdjustments + b.voids + b.refunds)) {
    out.push(
      `periodPayments ${st.periodPayments} != grossReceipts + creditAdjustments + voids + refunds ` +
        `${money(b.grossReceipts + b.creditAdjustments + b.voids + b.refunds)}`,
    );
  }
  if (!sameMoney(st.closingBalance, st.previousBalance + st.periodCharges - st.periodPayments)) {
    out.push(`closingBalance ${st.closingBalance} != previous + charges − payments`);
  }
  const debits = st.lines.reduce((s, l) => s + l.debit, 0);
  const credits = st.lines.reduce((s, l) => s + l.credit, 0);
  if (!sameMoney(debits, st.periodCharges) || !sameMoney(credits, st.periodPayments)) {
    out.push(`the lines add up to ${money(debits)} / ${money(credits)}, not the period totals`);
  }
  const last = st.lines[st.lines.length - 1];
  if (last && !sameMoney(last.balance, st.closingBalance)) out.push(`the last line ends at ${last.balance}, not ${st.closingBalance}`);
  if (!sameMoney(st.closingBalance, accountBalance)) out.push(`closingBalance ${st.closingBalance} != account balance ${accountBalance}`);
  return out;
}

/** The figures a regenerated statement must repeat (audit §13 invariant 10). */
export function statementFigures(st: StatementView): string {
  return JSON.stringify([
    st.previousBalance, st.periodCharges, st.periodPayments, st.closingBalance,
    ...BREAKDOWN.map((k) => st[k] ?? null),
    st.lines.map((l) => [l.debit, l.credit, l.balance]),
  ]);
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

export const FEES = [
  { key: 'tuition', title: 'Tuition', feeType: 'tuition', amount: 4000 },
  { key: 'transport', title: 'Transport', feeType: 'transportation', amount: 1200 },
] as const;

/** Whole rupees, so nothing here depends on paisa rounding (F-05 is its own test). */
export function chequePart(amountDue: number): number {
  return Math.max(1, Math.floor(amountDue * 0.4));
}

export function familyLegs(dueA: number, dueB: number): { a: number; b: number } {
  return { a: money(dueA), b: Math.max(1, Math.floor(dueB / 2)) };
}

/** The corrections, in whole rupees. */
export const CORRECTIONS = {
  adjustment: 500,
  refundReturnMoney: 600,
  refundPriceReduced: 400,
  openingRaise: 3000,
  openingLower: 1000,
} as const;

export function isoDaysFrom(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The school's calendar day. */
export function localDay(timeZone: string, at: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

export type StepStatus = 'PASS' | 'FAIL' | 'SKIP';

export interface StepResult {
  phase: string;
  step: string;
  status: StepStatus;
  /** Sanitised: counts, amounts and codes only. */
  detail: string;
  violations: number;
}

export interface RehearsalSummary {
  runId: string;
  startedAt: string;
  finishedAt?: string;
  students: number;
  counts: Record<string, number>;
  totals: Record<string, number>;
  steps: StepResult[];
  result: 'PASS' | 'FAIL';
}

/** In redaction order: a whole ARN goes before the account id inside it. */
const IDENTIFIER_PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ['an ARN', /arn:aws[^\s"']*/i],
  ['a role or session name', /(?:assumed-role|role|user)\/[A-Za-z0-9+=,.@_/-]+/],
  ['an AWS hostname', /[A-Za-z0-9.-]*amazonaws\.com/i],
  ['a user pool id', /[a-z]{2}-[a-z]+-\d_[A-Za-z0-9]+/],
  ['a UUID', /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i],
  ['a ULID', /(?<![0-9A-Za-z])[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-Za-z])/],
  ['an email address', /[^\s@"]+@[^\s@"]+\.[a-z]{2,}/i],
  ['an account id', /(?<!\d)\d{12}(?!\d)/],
  ['a token', /eyJ[A-Za-z0-9_-]{10,}/],
  ['a URL', /https?:\/\/\S*/i],
];

/** Throws if the text carries anything that identifies a tenant, a person or an environment. */
export function assertSanitised(text: string): void {
  for (const [what, re] of IDENTIFIER_PATTERNS) {
    if (re.test(text)) throw new Error(`The summary would carry ${what}; refusing to print it`);
  }
}

/** Error text from a service, with identifiers cut out. */
export function sanitiseDetail(text: string): string {
  let out = text;
  for (const [, re] of IDENTIFIER_PATTERNS) out = out.replace(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`), '<redacted>');
  return out.slice(0, 300);
}

export function renderSummary(s: RehearsalSummary): string {
  const lines = [
    `Finance term rehearsal ${s.runId}: ${s.result}`,
    `  students: ${s.students}`,
    ...Object.entries(s.counts).map(([k, v]) => `  ${k}: ${v}`),
    ...Object.entries(s.totals).map(([k, v]) => `  ${k}: ${money(v).toFixed(2)}`),
    '  steps:',
    ...s.steps.map((r) => `    [${r.status}] ${r.phase} / ${r.step}${r.detail ? ` — ${r.detail}` : ''} (violations ${r.violations})`),
  ];
  const text = lines.join('\n');
  assertSanitised(text);
  return text;
}

/** A docs/deploys/INDEX.md entry; the owner adds the PR numbers and the environment word. */
export function renderIndexEntry(s: RehearsalSummary, day: string): string {
  const passed = s.steps.filter((r) => r.status === 'PASS').length;
  const skipped = s.steps.filter((r) => r.status === 'SKIP');
  const text = [
    `### ${day} — Finance term rehearsal (FIN-10.1/10.2) — ${s.result === 'PASS' ? 'Green' : 'Red'}`,
    '',
    `- **Scope:** run ${s.runId}, ${s.students} rehearsal students on the internal-dev tenant. PRs: <fill in>.`,
    `- **Steps:** ${passed} passed, ${s.steps.length - passed - skipped.length} failed, ${skipped.length} skipped` +
      (skipped.length ? ` (${skipped.map((r) => r.step).join('; ')})` : '') + '.',
    `- **Reconciliation:** ${s.steps.reduce((n, r) => n + r.violations, 0)} violations across every step.`,
    `- **Counts:** ${Object.entries(s.counts).map(([k, v]) => `${k} ${v}`).join(', ')}.`,
    `- **Totals (NPR):** ${Object.entries(s.totals).map(([k, v]) => `${k} ${money(v).toFixed(2)}`).join(', ')}.`,
    '- **Raw output:** kept outside the repository.',
  ].join('\n');
  assertSanitised(text);
  return text;
}

// ---------------------------------------------------------------------------
// The sequence
// ---------------------------------------------------------------------------

export interface RehearsalOptions {
  runId: string;
  schoolId: string;
  /** At least three: the first two are billed and paid as one family. */
  studentIds: string[];
  academicYear: string;
  academicYearId: string;
  /** The school's calendar day. */
  today: string;
  keepFees?: boolean;
  /** A skipped role step fails the run instead (REQUIRE_SECOND_ROLES=1). */
  requireSecondRoles?: boolean;
  /** Charge adjustments off fails the run instead of skipping (REQUIRE_CHARGE_ADJUSTMENTS=1). */
  requireChargeAdjustments?: boolean;
  /** Called after every step's books check, e.g. for `assertBooks` in the integration test. */
  afterStep?: (step: string) => Promise<void>;
  log?: (line: string) => void;
}

export interface RehearsalState {
  feeIds: string[];
  invoices: Map<string, InvoiceView>;
  payments: { cash?: PaymentView; cheque?: PaymentView; family?: PaymentView };
}

export class Rehearsal {
  readonly summary: RehearsalSummary;
  readonly state: RehearsalState = { feeIds: [], invoices: new Map(), payments: {} };
  private phase = '';

  constructor(
    readonly driver: RehearsalDriver,
    readonly opts: RehearsalOptions,
  ) {
    assertRunId(opts.runId);
    if (opts.studentIds.length < 3) throw new Error('The rehearsal needs at least three students');
    if (new Set(opts.studentIds).size !== opts.studentIds.length) throw new Error('The rehearsal students must be distinct');
    this.summary = {
      runId: opts.runId,
      startedAt: new Date().toISOString(),
      students: opts.studentIds.length,
      counts: {},
      totals: {},
      steps: [],
      result: 'PASS',
    };
  }

  get label(): string {
    return runLabel(this.opts.runId);
  }

  get failed(): boolean {
    return this.summary.steps.some((s) => s.status === 'FAIL');
  }

  count(key: string, by = 1): void {
    this.summary.counts[key] = (this.summary.counts[key] ?? 0) + by;
  }

  total(key: string, amount: number): void {
    this.summary.totals[key] = money((this.summary.totals[key] ?? 0) + amount);
  }

  key(step: string): string {
    return stableKey(this.opts.runId, step);
  }

  private log(line: string): void {
    (this.opts.log ?? ((l: string) => process.stderr.write(`${l}\n`)))(line);
  }

  beginPhase(name: string): void {
    this.phase = name;
    this.log(`\n== ${name}`);
  }

  skip(step: string, why: string, required = false): void {
    if (required) {
      this.summary.steps.push({ phase: this.phase, step, status: 'FAIL', detail: `required, but ${why}`, violations: 0 });
      this.summary.result = 'FAIL';
      this.log(`  [FAIL] ${step}: required, but ${why}`);
      return;
    }
    this.summary.steps.push({ phase: this.phase, step, status: 'SKIP', detail: why, violations: 0 });
    this.log(`  [SKIP] ${step}: ${why}`);
    this.log('  !!!!! SKIPPED — this step did not run; the rehearsal is incomplete without it !!!!!');
  }

  /**
   * Runs one step, then the books check. Returns false (and records FAIL) on
   * an error or a violation; later steps that depend on it should not run.
   */
  async step(step: string, fn: () => Promise<string>): Promise<boolean> {
    let detail = '';
    let violations: Violation[] = [];
    try {
      detail = (await fn()) || '';
      violations = reconcileScoped(await this.driver.loadBooks(), this.opts.schoolId, this.opts.studentIds);
      if (violations.length) {
        throw new Error(`reconcile: ${violations.map((v) => v.check).join(', ')}`);
      }
      await this.opts.afterStep?.(step);
      this.summary.steps.push({ phase: this.phase, step, status: 'PASS', detail: sanitiseDetail(detail), violations: 0 });
      this.log(`  [PASS] ${step}${detail ? `: ${sanitiseDetail(detail)}` : ''}`);
      return true;
    } catch (e) {
      const message = sanitiseDetail((e as Error)?.message ?? String(e));
      this.summary.steps.push({ phase: this.phase, step, status: 'FAIL', detail: message, violations: violations.length });
      this.summary.result = 'FAIL';
      this.log(`  [FAIL] ${step}: ${message}`);
      return false;
    }
  }

  async account(studentId: string): Promise<AccountView> {
    const a = await this.driver.getAccount(studentId);
    if (!a) throw new Error('A rehearsal student has no billing account');
    return a;
  }

  async invoiceOf(studentId: string): Promise<InvoiceView> {
    const inv = (await this.driver.listInvoices(studentId)).find(
      (i) => i.billingPeriod === this.label && i.status !== 'cancelled',
    );
    if (!inv) throw new Error("A rehearsal student has no invoice for this run's period");
    this.state.invoices.set(studentId, inv);
    return inv;
  }

  /** Runs `fn` and checks each listed student's balance moved by its delta. */
  async expectBalances(deltas: Record<string, number>, fn: () => Promise<void>): Promise<void> {
    const before = new Map<string, number>();
    for (const id of Object.keys(deltas)) before.set(id, (await this.account(id)).balance);
    await fn();
    for (const [id, delta] of Object.entries(deltas)) {
      const after = (await this.account(id)).balance;
      if (!sameMoney(after - before.get(id)!, delta)) {
        throw new Error(`a balance moved by ${money(after - before.get(id)!)}; expected ${money(delta)}`);
      }
    }
  }

  /** Exactly one live invoice per student carries the run's period. */
  async expectOneInvoiceEach(): Promise<void> {
    for (const id of this.opts.studentIds) {
      const n = (await this.driver.listInvoices(id)).filter((i) => i.billingPeriod === this.label && i.status !== 'cancelled').length;
      if (n !== 1) throw new Error(`a student has ${n} invoices for this run's period; expected 1`);
    }
  }

  /** Sends a keyed payment twice: the retry must return the same payment. */
  async payOnce(input: PaymentInput): Promise<PaymentView> {
    const first = await this.driver.recordPayment(input);
    const again = await this.driver.recordPayment(input);
    if (again.id !== first.id) throw new Error('a retried payment with the same key posted a second payment');
    return first;
  }

  // --- FIN-10.1 -------------------------------------------------------------

  async setup(): Promise<boolean> {
    this.beginPhase('Setup');
    return this.step('Fee structures for the term', async () => {
      const existing = await this.driver.listFeeStructureNames(this.opts.academicYear);
      if (existing.some((n) => n.includes(this.label))) {
        throw new Error('this run id has already been used at the school; start a new run');
      }
      // The fee list hides a fee cleanup deleted; its invoices keep the label.
      for (const id of this.opts.studentIds) {
        if ((await this.driver.listInvoices(id)).some((i) => i.billingPeriod === this.label)) {
          throw new Error('this run id has already been used at the school; start a new run');
        }
      }
      for (const fee of FEES) {
        const created = await this.driver.createFeeStructure({
          name: `${fee.title} — ${this.label}`,
          academicYear: this.opts.academicYear,
          academicYearId: this.opts.academicYearId,
          feeType: fee.feeType,
          amount: fee.amount,
          frequency: 'monthly',
          effectiveFrom: this.opts.today,
        });
        this.state.feeIds.push(created.id);
        this.count('feeStructures');
      }
      return `${FEES.length} fee structures, ${FEES.reduce((s, f) => s + f.amount, 0)} per student per term`;
    });
  }

  async bill(): Promise<boolean> {
    this.beginPhase('Bulk bill');
    const generated = await this.step('Bulk-generate the term for every rehearsal student', async () => {
      const input = {
        studentIds: this.opts.studentIds,
        feeStructureIds: this.state.feeIds,
        academicYear: this.opts.academicYear,
        billingPeriod: this.label,
        dueDate: isoDaysFrom(this.opts.today, 15),
        notes: this.label,
      };
      const out = await this.driver.bulkGenerate(input, this.key('bulk-generate'));
      if (out.generated !== this.opts.studentIds.length || out.skipped !== 0 || out.errors.length !== 0) {
        throw new Error(`generated ${out.generated}, skipped ${out.skipped}, errors ${out.errors.length}; expected every student billed`);
      }
      const replay = await this.driver.bulkGenerate(input, this.key('bulk-generate'));
      if ([...replay.invoiceIds].sort().join() !== [...out.invoiceIds].sort().join()) {
        throw new Error('a retried bulk-generate did not replay the first result');
      }
      await this.expectOneInvoiceEach();
      this.count('invoicesGenerated', out.generated);
      return `${out.generated} drafts; the retry replayed`;
    });
    if (!generated) return false;

    return this.step('Issue the drafts', async () => {
      const drafts: string[] = [];
      for (const id of this.opts.studentIds) {
        const inv = await this.invoiceOf(id);
        if (inv.status === 'draft') drafts.push(inv.id);
      }
      const out = await this.driver.issueInvoices(drafts);
      if (out.failed !== 0 || out.issued !== drafts.length) throw new Error(`issued ${out.issued}, failed ${out.failed}`);
      let billed = 0;
      for (const id of this.opts.studentIds) {
        const inv = await this.invoiceOf(id);
        if (inv.status !== 'issued') throw new Error(`an invoice is '${inv.status}' after issue`);
        if (!(inv.grandTotal > 0) || !sameMoney(inv.amountDue, inv.grandTotal)) {
          throw new Error(`an issued invoice owes ${inv.amountDue} of ${inv.grandTotal}`);
        }
        billed += inv.grandTotal;
      }
      this.count('invoicesIssued', out.issued);
      this.total('billed', billed);
      return `${out.issued} issued, billed ${money(billed).toFixed(2)}`;
    });
  }

  async collect(): Promise<boolean> {
    this.beginPhase('Collect');
    const [a, b, c] = this.opts.studentIds;

    const cash = await this.step('Cash: one invoice paid in full', async () => {
      const inv = await this.invoiceOf(c);
      await this.expectBalances({ [c]: -inv.amountDue }, async () => {
        this.state.payments.cash = await this.payOnce({
          gateway: 'cash',
          amount: inv.amountDue,
          invoiceId: inv.id,
          notes: this.label,
          idempotencyKey: this.key('cash'),
        });
      });
      const after = await this.invoiceOf(c);
      if (after.status !== 'paid' || !sameMoney(after.amountDue, 0)) throw new Error(`the invoice is '${after.status}', owing ${after.amountDue}`);
      this.count('paymentsCash');
      this.total('collected', inv.amountDue);
      return `cash ${money(inv.amountDue).toFixed(2)}; the retry replayed`;
    });

    const cheque = await this.step('Cheque: part of one invoice', async () => {
      const inv = await this.invoiceOf(a);
      const amount = chequePart(inv.amountDue);
      await this.expectBalances({ [a]: -amount }, async () => {
        this.state.payments.cheque = await this.payOnce({
          gateway: 'cheque',
          amount,
          invoiceId: inv.id,
          referenceNumber: `${this.label} CHQ`,
          notes: this.label,
          idempotencyKey: this.key('cheque'),
        });
      });
      const after = await this.invoiceOf(a);
      if (after.status !== 'partially_paid') throw new Error(`the invoice is '${after.status}' after a part payment`);
      this.count('paymentsCheque');
      this.total('collected', amount);
      return `cheque ${money(amount).toFixed(2)}; the retry replayed`;
    });

    const family = await this.step('Family payment: one receipt across two students', async () => {
      const invA = await this.invoiceOf(a);
      const invB = await this.invoiceOf(b);
      const legs = familyLegs(invA.amountDue, invB.amountDue);
      const amount = money(legs.a + legs.b);
      await this.expectBalances({ [a]: -legs.a, [b]: -legs.b }, async () => {
        this.state.payments.family = await this.payOnce({
          gateway: 'bank_transfer',
          amount,
          applications: [
            { invoiceId: invA.id, amount: legs.a },
            { invoiceId: invB.id, amount: legs.b },
          ],
          referenceNumber: `${this.label} FAM`,
          notes: this.label,
          idempotencyKey: this.key('family'),
        });
      });
      const [afterA, afterB] = [await this.invoiceOf(a), await this.invoiceOf(b)];
      if (afterA.status !== 'paid') throw new Error(`the first family invoice is '${afterA.status}'`);
      if (afterB.status !== 'partially_paid') throw new Error(`the second family invoice is '${afterB.status}'`);
      this.count('paymentsFamily');
      this.total('collected', amount);
      return `family ${money(amount).toFixed(2)} over 2 invoices; the retry replayed`;
    });

    return cash && cheque && family;
  }

  // --- FIN-10.2 -------------------------------------------------------------

  /** Every rehearsal student's statement holds its identities and regenerates the same. */
  async checkStatements(): Promise<void> {
    for (const id of this.opts.studentIds) {
      const account = await this.account(id);
      const first = await this.driver.getStatement(account.id);
      const errors = statementErrors(first, account.balance);
      if (errors.length) throw new Error(`statement: ${errors.join('; ')}`);
      const again = await this.driver.getStatement(account.id);
      if (statementFigures(again) !== statementFigures(first)) throw new Error('a regenerated statement gave different figures');
    }
  }

  /** A step whose books check also covers the statements. */
  private stepWithStatements(step: string, fn: () => Promise<string>): Promise<boolean> {
    return this.step(step, async () => {
      const detail = await fn();
      await this.checkStatements();
      return detail;
    });
  }

  /** With ACCOUNTANT_TOKEN, a concession tried as the Accountant must be refused and change nothing. */
  async accountantRefused(step: string, action: string, studentId: string, fn: () => Promise<void>): Promise<boolean> {
    if (!this.driver.has('accountant')) {
      this.skip(step, 'ACCOUNTANT_TOKEN is not set (#826)', this.opts.requireSecondRoles);
      return !this.opts.requireSecondRoles;
    }
    return this.step(step, async () => {
      await this.expectBalances({ [studentId]: 0 }, async () => {
        try {
          await fn();
        } catch (e) {
          if (e instanceof RehearsalRefusal && e.status === 403 && e.code === 'APPROVER_REQUIRED') return;
          throw e;
        }
        throw new Error(`the Accountant was allowed a ${action}`);
      });
      return `403 APPROVER_REQUIRED (${action})`;
    });
  }

  async corrections(): Promise<boolean> {
    this.beginPhase('Corrections');
    const [a, b, c] = this.opts.studentIds;
    const { cash, cheque } = this.state.payments;
    if (!cash || !cheque) throw new Error('corrections need the collection payments');
    let ok = true;

    const adjustments = await this.driver.chargeAdjustmentsEnabled();
    if (!adjustments) {
      const why = 'FINANCE_CHARGE_ADJUSTMENTS_ENABLED is off on the server';
      this.skip('Charge adjustment', why, this.opts.requireChargeAdjustments);
      this.skip('Refund, price_reduced', why, this.opts.requireChargeAdjustments);
      if (this.opts.requireChargeAdjustments) ok = false;
    } else {
      const invB = await this.invoiceOf(b);
      const amount = Math.min(CORRECTIONS.adjustment, Math.floor(invB.amountDue));
      const body = { amount, reason: `${this.label} adjustment`, idempotencyKey: this.key('adjustment') };
      ok = (await this.accountantRefused('Charge adjustment refused to an Accountant', 'charge_adjustment', b, () =>
        this.driver.adjustCharge('accountant', invB.id, { ...body, idempotencyKey: this.key('adjustment-accountant') }),
      )) && ok;
      ok = (await this.stepWithStatements('Charge adjustment (TenantAdmin), retried once', async () => {
        await this.expectBalances({ [b]: -amount }, async () => {
          await this.driver.adjustCharge('admin', invB.id, body);
          await this.driver.adjustCharge('admin', invB.id, body);
        });
        const after = await this.invoiceOf(b);
        if (!sameMoney((after.amountCredited ?? 0) - (invB.amountCredited ?? 0), amount)) {
          throw new Error(`amountCredited moved by ${money((after.amountCredited ?? 0) - (invB.amountCredited ?? 0))}`);
        }
        this.count('chargeAdjustments');
        this.total('adjusted', amount);
        return `lowered ${money(amount).toFixed(2)}; the retry posted nothing`;
      })) && ok;
    }

    ok = (await this.stepWithStatements('Refund, return_money: the charge stands', async () => {
      const amount = CORRECTIONS.refundReturnMoney;
      const body = { amount, reason: `${this.label} return money`, idempotencyKey: this.key('refund-return'), mode: 'return_money' as const };
      await this.expectBalances({ [c]: amount }, async () => {
        await this.driver.refund('admin', cash.id, body);
        await this.driver.refund('admin', cash.id, body);
      });
      const inv = await this.invoiceOf(c);
      if (inv.status !== 'partially_paid' || !sameMoney(inv.amountDue, amount)) {
        throw new Error(`the invoice is '${inv.status}' owing ${inv.amountDue}; expected ${amount} due again`);
      }
      this.count('refundsReturnMoney');
      this.total('refunded', amount);
      return `refunded ${amount.toFixed(2)}, due again; the retry posted nothing`;
    })) && ok;

    if (adjustments) {
      const amount = CORRECTIONS.refundPriceReduced;
      const body = { amount, reason: `${this.label} price reduced`, mode: 'price_reduced' as const };
      ok = (await this.accountantRefused('Refund, price_reduced, refused to an Accountant', 'price_reduced_refund', c, () =>
        this.driver.refund('accountant', cash.id, { ...body, idempotencyKey: this.key('refund-price-accountant') }),
      )) && ok;
      ok = (await this.stepWithStatements('Refund, price_reduced (TenantAdmin): the balance is unchanged', async () => {
        const before = await this.invoiceOf(c);
        await this.expectBalances({ [c]: 0 }, async () => {
          await this.driver.refund('admin', cash.id, { ...body, idempotencyKey: this.key('refund-price') });
          await this.driver.refund('admin', cash.id, { ...body, idempotencyKey: this.key('refund-price') });
        });
        const after = await this.invoiceOf(c);
        if (!sameMoney((after.amountCredited ?? 0) - (before.amountCredited ?? 0), amount) || !sameMoney(after.amountDue, before.amountDue)) {
          throw new Error(`credited ${money((after.amountCredited ?? 0) - (before.amountCredited ?? 0))}, due ${before.amountDue} → ${after.amountDue}`);
        }
        this.count('refundsPriceReduced');
        this.total('refunded', amount);
        this.total('adjusted', amount);
        return `refunded ${amount.toFixed(2)} and lowered the charge by it; the retry posted nothing`;
      })) && ok;
    }

    ok = (await this.stepWithStatements('Void: the cheque bounced', async () => {
      await this.expectBalances({ [a]: cheque.amount }, () => this.driver.voidPayment('admin', cheque.id, `${this.label} cheque returned`));
      const inv = await this.invoiceOf(a);
      if (inv.status !== 'partially_paid') throw new Error(`the invoice is '${inv.status}' after the void`);
      this.count('voids');
      this.total('voided', cheque.amount);
      return `voided ${money(cheque.amount).toFixed(2)}`;
    })) && ok;

    const invA = await this.invoiceOf(a);
    ok = (await this.accountantRefused('Write-off refused to an Accountant', 'write_off', a, () =>
      this.driver.setInvoiceStatus('accountant', invA.id, 'written_off', `${this.label} write-off`),
    )) && ok;
    if (!this.driver.has('principal')) {
      this.skip('Write-off of the unpaid remainder (Principal)', 'PRINCIPAL_TOKEN is not set (#826)', this.opts.requireSecondRoles);
      if (this.opts.requireSecondRoles) ok = false;
    } else {
      ok = (await this.stepWithStatements('Write-off of the unpaid remainder (Principal)', async () => {
        const due = invA.amountDue;
        await this.expectBalances({ [a]: -due }, () => this.driver.setInvoiceStatus('principal', invA.id, 'written_off', `${this.label} write-off`));
        const inv = await this.invoiceOf(a);
        if (inv.status !== 'written_off' || !sameMoney(inv.amountDue, 0)) throw new Error(`the invoice is '${inv.status}' owing ${inv.amountDue}`);
        this.count('writeOffs');
        this.total('writtenOff', due);
        return `wrote off ${money(due).toFixed(2)}`;
      })) && ok;
    }

    ok = (await this.openingBalance(c)) && ok;
    return ok;
  }

  async openingBalance(studentId: string): Promise<boolean> {
    const account = await this.account(studentId);
    const current = account.openingBalance ?? 0;
    const raised = money(current + CORRECTIONS.openingRaise);
    const lowered = money(raised - CORRECTIONS.openingLower);
    const asOf = isoDaysFrom(this.opts.today, -30);
    const note = `${this.label} previous dues`;

    const refused = await this.step('Opening balance on an account with history needs the confirmation', async () => {
      await this.expectBalances({ [studentId]: 0 }, async () => {
        try {
          await this.driver.setOpeningBalance('admin', account.id, { amount: raised, asOf, note }, this.key('opening-unconfirmed'));
        } catch (e) {
          if (e instanceof RehearsalRefusal && e.code === 'OPENING_BALANCE_HAS_HISTORY') return;
          throw e;
        }
        throw new Error('an opening balance was set on an account with history without the confirmation');
      });
      return 'refused OPENING_BALANCE_HAS_HISTORY';
    });
    const set = await this.stepWithStatements('Opening balance set, with the history confirmation and a note', async () => {
      const body = { amount: raised, asOf, note, confirmExistingHistory: true };
      await this.expectBalances({ [studentId]: CORRECTIONS.openingRaise }, async () => {
        await this.driver.setOpeningBalance('admin', account.id, body, this.key('opening-set'));
        await this.driver.setOpeningBalance('admin', account.id, body, this.key('opening-set'));
      });
      this.count('openingBalanceChanges');
      this.total('openingBalanceNet', CORRECTIONS.openingRaise);
      return `raised by ${CORRECTIONS.openingRaise.toFixed(2)}; the retry replayed`;
    });
    if (!set) return false;
    const revised = await this.stepWithStatements('Opening balance revised downward', async () => {
      const body = { amount: lowered, asOf, note: `${note}, revised`, confirmExistingHistory: true };
      await this.expectBalances({ [studentId]: -CORRECTIONS.openingLower }, async () => {
        await this.driver.setOpeningBalance('admin', account.id, body, this.key('opening-revise'));
        await this.driver.setOpeningBalance('admin', account.id, body, this.key('opening-revise'));
      });
      const after = await this.account(studentId);
      if (!sameMoney(after.openingBalance ?? 0, lowered)) throw new Error(`the opening balance reads ${after.openingBalance}`);
      this.count('openingBalanceChanges');
      this.total('openingBalanceNet', -CORRECTIONS.openingLower);
      return `lowered by ${CORRECTIONS.openingLower.toFixed(2)}; the retry replayed`;
    });
    return refused && revised;
  }

  async statements(): Promise<boolean> {
    this.beginPhase('Statements');
    return this.step('Regenerate every rehearsal statement', async () => {
      await this.checkStatements();
      this.count('statements', this.opts.studentIds.length);
      return `${this.opts.studentIds.length} statements: breakdown identities hold, closing = balance, regenerated identically`;
    });
  }

  async cleanup(): Promise<void> {
    if (this.opts.keepFees || this.state.feeIds.length === 0) return;
    this.beginPhase('Cleanup');
    await this.step("Remove the run's fee structures", async () => {
      let retired = 0;
      for (const id of this.state.feeIds) {
        try {
          await this.driver.deleteFeeStructure(id);
        } catch (e) {
          // A billed fee cannot be deleted; retiring it keeps its billing history.
          if (!(e instanceof RehearsalRefusal && e.code === 'FEE_STRUCTURE_BILLED')) throw e;
          await this.driver.retireFeeStructure(id);
          retired++;
        }
      }
      return `${this.state.feeIds.length - retired} deleted, ${retired} billed and retired; invoices keep their lines`;
    });
  }

  /** Setup through collection (FIN-10.1), then corrections and statements (FIN-10.2). */
  async run(): Promise<RehearsalSummary> {
    try {
      if ((await this.setup()) && (await this.bill()) && (await this.collect())) {
        await this.corrections();
        await this.statements();
      }
    } catch (e) {
      this.summary.steps.push({
        phase: this.phase, step: 'Run aborted', status: 'FAIL', detail: sanitiseDetail((e as Error)?.message ?? String(e)), violations: 0,
      });
      this.log(`  [FAIL] Run aborted: ${sanitiseDetail((e as Error)?.message ?? String(e))}`);
    } finally {
      await this.cleanup();
      this.summary.finishedAt = new Date().toISOString();
      if (this.failed) this.summary.result = 'FAIL';
    }
    return this.summary;
  }
}

// ---------------------------------------------------------------------------
// HTTP driver (the deployed API)
// ---------------------------------------------------------------------------

type Http = <T>(method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<T>;

export function httpClient(base: string, jwt: string, fetchImpl: typeof fetch = fetch): Http {
  return async <T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> => {
    const keyed = 'Idempotency-Key' in headers || (body as { idempotencyKey?: string } | undefined)?.idempotencyKey !== undefined;
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      try {
        res = await fetchImpl(`${base.replace(/\/$/, '')}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${jwt}`,
            Accept: 'application/json',
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...headers,
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
      } catch (e) {
        if (keyed && attempt < 2) continue;
        throw e;
      }
      if (res.status >= 500 && keyed && attempt < 2) continue;
      const text = await res.text();
      if (!res.ok) {
        let code: string | undefined;
        try {
          code = (JSON.parse(text) as { code?: string }).code;
        } catch {
          code = undefined;
        }
        throw new RehearsalRefusal(res.status, code, `${method} → ${res.status}${code ? ` ${code}` : ''}`);
      }
      return (text ? JSON.parse(text) : undefined) as T;
    }
  };
}

export interface HttpDriverConfig {
  schoolId: string;
  tokens: Partial<Record<Role, string>>;
  books: () => Promise<BooksSnapshot>;
  fetchImpl?: typeof fetch;
  base: string;
}

export class HttpDriver implements RehearsalDriver {
  protected readonly clients: Partial<Record<Role, Http>> = {};
  protected readonly s: string;

  constructor(protected readonly cfg: HttpDriverConfig) {
    for (const [role, token] of Object.entries(cfg.tokens) as [Role, string | undefined][]) {
      if (token) this.clients[role] = httpClient(cfg.base, token, cfg.fetchImpl);
    }
    this.s = `/finance/schools/${cfg.schoolId}`;
  }

  has(role: Role): boolean {
    return this.clients[role] !== undefined;
  }

  protected as(role: Role): Http {
    const c = this.clients[role];
    if (!c) throw new Error(`No ${role} token`);
    return c;
  }

  async listFeeStructureNames(academicYear: string): Promise<string[]> {
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.as('admin')<{ items: Array<{ name: string }>; lastEvaluatedKey?: string; hasMore: boolean }>(
        'GET',
        `${this.s}/fee-structures?academicYear=${encodeURIComponent(academicYear)}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      names.push(...(page.items ?? []).map((f) => f.name));
      cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
    } while (cursor);
    return names;
  }

  createFeeStructure(input: FeeStructureInput): Promise<{ id: string }> {
    return this.as('admin')('POST', `${this.s}/fee-structures`, { ...input, currency: 'NPR', taxRate: 0, gradeLevels: [] });
  }

  async deleteFeeStructure(id: string): Promise<void> {
    await this.as('admin')('DELETE', `${this.s}/fee-structures/${id}`);
  }

  async retireFeeStructure(id: string): Promise<void> {
    await this.as('admin')('PATCH', `${this.s}/fee-structures/${id}`, { isActive: false });
  }

  bulkGenerate(input: BulkGenerateInput, idempotencyKey: string): Promise<BulkGenerateOutput> {
    return this.as('admin')('POST', `${this.s}/invoices/bulk-generate`, { selectionMode: 'students', ...input }, {
      'Idempotency-Key': idempotencyKey,
    });
  }

  issueInvoices(invoiceIds: string[]): Promise<{ issued: number; failed: number }> {
    return this.as('admin')('POST', `${this.s}/invoices/bulk-issue`, { invoiceIds });
  }

  async listInvoices(studentId: string): Promise<InvoiceView[]> {
    const out: InvoiceView[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.as('admin')<{ items: InvoiceView[]; lastEvaluatedKey?: string; hasMore: boolean }>(
        'GET',
        `${this.s}/invoices?studentId=${studentId}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      out.push(...(page.items ?? []));
      cursor = page.hasMore ? page.lastEvaluatedKey : undefined;
    } while (cursor);
    return out;
  }

  async getAccount(studentId: string): Promise<AccountView | undefined> {
    const page = await this.as('admin')<{ items: AccountView[] }>('GET', `${this.s}/student-accounts?studentId=${studentId}`);
    return (page.items ?? [])[0];
  }

  recordPayment(input: PaymentInput): Promise<PaymentView> {
    return this.as('admin')('POST', `${this.s}/payments/manual`, input, { 'Idempotency-Key': input.idempotencyKey });
  }

  async chargeAdjustmentsEnabled(): Promise<boolean> {
    // A note that does not exist answers 404 either way; the code says whether the switch is on. Nothing is written.
    try {
      await this.as('admin')('POST', `${this.s}/credit-notes/${stableKey('probe', 'credit-note')}/apply`, {
        invoiceId: stableKey('probe', 'invoice'),
        amount: 1,
        idempotencyKey: stableKey('probe', String(Date.now())),
      });
    } catch (e) {
      if (e instanceof RehearsalRefusal && e.status === 404 && e.code === 'CHARGE_ADJUSTMENTS_DISABLED') return false;
      if (e instanceof RehearsalRefusal && e.status === 404 && e.code === 'CREDIT_NOTE_NOT_FOUND') return true;
      throw e;
    }
    throw new Error('the charge-adjustment probe was answered with success');
  }

  async adjustCharge(as: Role, invoiceId: string, input: { amount: number; reason: string; idempotencyKey: string }): Promise<void> {
    await this.as(as)('POST', `${this.s}/invoices/${invoiceId}/adjustments`, input);
  }

  async refund(
    as: Role,
    paymentId: string,
    input: { amount: number; reason: string; idempotencyKey: string; mode: 'return_money' | 'price_reduced' },
  ): Promise<void> {
    await this.as(as)('POST', `${this.s}/payments/${paymentId}/refund`, input);
  }

  async voidPayment(as: Role, paymentId: string, reason: string): Promise<void> {
    await this.as(as)('POST', `${this.s}/payments/${paymentId}/void`, { reason });
  }

  async setInvoiceStatus(as: Role, invoiceId: string, status: string, reason: string): Promise<void> {
    await this.as(as)('PATCH', `${this.s}/invoices/${invoiceId}`, { status, reason });
  }

  async setOpeningBalance(as: Role, accountId: string, input: OpeningBalanceInput, idempotencyKey: string): Promise<void> {
    await this.as(as)('PUT', `${this.s}/student-accounts/${accountId}/opening-balance`, input, { 'Idempotency-Key': idempotencyKey });
  }

  getStatement(accountId: string): Promise<StatementView> {
    return this.as('admin')('GET', `${this.s}/student-accounts/${accountId}/statement`);
  }

  loadBooks(): Promise<BooksSnapshot> {
    return this.cfg.books();
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface Args {
  schoolId: string;
  studentIds: string[];
  academicYear: string;
  academicYearId: string;
  confirm?: string;
  runId?: string;
  region: string;
  identityTable: string;
  financeTable: string;
  timeZone: string;
  summaryFile?: string;
  indexEntry: boolean;
  keepFees: boolean;
}

export function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const required = (flag: string): string => {
    const v = get(flag);
    if (!v) throw new Error(`Missing required arg: ${flag}`);
    return v;
  };
  const studentIds = required('--students').split(',').map((s) => s.trim()).filter(Boolean);
  if (studentIds.length < 3) throw new Error('--students needs at least three ids');
  const runId = get('--run-id');
  if (runId) assertRunId(runId);
  return {
    schoolId: required('--school'),
    studentIds,
    academicYear: required('--academic-year'),
    academicYearId: required('--academic-year-id'),
    confirm: get('--confirm'),
    runId,
    region: get('--region') ?? 'ap-south-1',
    identityTable: get('--identity-table') ?? 'edforge-identity-basic',
    financeTable: get('--finance-table') ?? 'edforge-finance-basic',
    timeZone: get('--time-zone') ?? 'Asia/Kathmandu',
    summaryFile: get('--summary'),
    indexEntry: argv.includes('--index-entry'),
    keepFees: argv.includes('--keep-fees'),
  };
}

export function roleTokens(env: NodeJS.ProcessEnv): Partial<Record<Role, string>> {
  return {
    admin: env.TENANT_ADMIN_TOKEN || undefined,
    principal: env.PRINCIPAL_TOKEN || undefined,
    accountant: env.ACCOUNTANT_TOKEN || undefined,
  };
}

export async function main(argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const args = parseArgs(argv);
  const base = env.EDFORGE_API_BASE;
  if (!base) throw new Error('Set EDFORGE_API_BASE in the environment');
  const tokens = roleTokens(env);
  if (!tokens.admin) throw new Error('Set TENANT_ADMIN_TOKEN in the environment');
  const tenantId = assertOneTenant(tokens);
  assertRoleClaims(tokens);

  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  const meta = await doc.send(new GetCommand({ TableName: args.identityTable, Key: { tenantId, entityKey: 'METADATA' } }));
  assertRehearsalTenant(meta.Item as TenantMetadata | undefined, args.confirm);

  const driver = new HttpDriver({
    base,
    schoolId: args.schoolId,
    tokens,
    books: async () => {
      const rows = await loadRows(doc, { table: args.financeTable, region: args.region, tenant: tenantId, allTenants: false } as never);
      return {
        accounts: rows.BILLING_ACCOUNT as unknown as AccountRow[],
        invoices: rows.INVOICE as unknown as InvoiceRow[],
        ledger: rows.LEDGER_ENTRY as unknown as LedgerRow[],
        creditNotes: rows.CREDIT_NOTE as unknown as CreditNoteRow[],
        payments: rows.PAYMENT as unknown as PaymentRow[],
      };
    },
  });

  const rehearsal = new Rehearsal(driver, {
    runId: args.runId ?? newRunId(),
    schoolId: args.schoolId,
    studentIds: args.studentIds,
    academicYear: args.academicYear,
    academicYearId: args.academicYearId,
    today: localDay(args.timeZone),
    keepFees: args.keepFees,
    requireSecondRoles: env.REQUIRE_SECOND_ROLES === '1',
    requireChargeAdjustments: env.REQUIRE_CHARGE_ADJUSTMENTS === '1',
  });
  const summary = await rehearsal.run();

  console.log(renderSummary(summary));
  if (args.summaryFile) {
    const json = JSON.stringify(summary, null, 2);
    assertSanitised(json);
    fs.mkdirSync(path.dirname(args.summaryFile), { recursive: true });
    fs.writeFileSync(args.summaryFile, `${json}\n`);
  }
  if (args.indexEntry) console.log(`\n${renderIndexEntry(summary, localDay(args.timeZone))}`);
  return summary.result === 'PASS' ? 0 : 1;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (e: unknown) => {
      process.stderr.write(`[term-rehearsal] FATAL: ${sanitiseDetail((e as Error)?.message ?? String(e))}\n`);
      process.exit(2);
    },
  );
}
