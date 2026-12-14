/**
/**
 * Finance balance reconciliation — is `account.balance` telling the truth?
 *
 * Pure: no AWS SDK, no I/O. The CLI (scripts/operations/
 * finance-balance-reconciliation.ts) and the scheduled reconciliation
 * function (./lambda/) both load rows and call reconcile().
 *
 * Every figure a parent sees (statement, invoice memo, "total due") derives
 * from `BillingAccount.balance`. This checks that number from two independent
 * directions, plus the document identities it rests on:
 *
 *   LEDGER_VS_BALANCE     Σ(ledger debit − credit) === account.balance
 *   DOCUMENTS_VS_BALANCE  account.balance === Σ amountDue(posted invoices)
 *                                           + (openingBalance − openingBalanceSettled)
 *   OPENING_COUNTER       0 <= openingBalanceSettled <= openingBalance
 *   INVOICE_IDENTITY      amountDue === max(0, grandTotal − amountPaid − amountCredited)
 *                         (and 0 for cancelled / written_off)
 *   INVOICE_NOT_POSTED    a live (issued, unpaid or paid) invoice has an
 *                         'invoice' ledger debit
 *   CANCELLED_STILL_OWED  a cancelled / written-off invoice whose debit was
 *                         posted has been reversed (a negative debit
 *                         referencing it), so the balance no longer counts it
 *   REVERSAL_WITHOUT_DEBIT  a cancel reversal exists only for an invoice that
 *                         was posted
 *   CREDIT_NOT_REFLECTED  every credit-note application is recorded on its
 *                         target invoice: as its `credit_note` adjustments
 *                         (FIN-5.11), or as `amountCredited` on a row written
 *                         before adjustments were listed
 *   ADJUSTMENTS_VS_CREDITED  an invoice that lists its adjustments has
 *                         Σ adjustments[].amount === amountCredited: every
 *                         lowering of the charge is itemised, and nothing
 *                         itemised went missing from the figure that nets it
 *   COUNTER_DISCOUNT_LINES  an invoice discounted while a payment was taken
 *                         (#1484) has grandTotal === Σ lineItems[].total: the
 *                         discount moved its line and its header together.
 *                         A difference recorded before the first such
 *                         discount (`headerDrift`) is allowed for. Rows never
 *                         discounted that way are not checked
 *   OPENING_LEGS_VS_COUNTER  openingBalanceSettled === Σ previous-balance legs
 *                         of the account's completed payments
 *   ACCOUNT_SCHOOL_MISMATCH  a student has billing accounts at one school only,
 *                         and (given an academics snapshot) it is the school
 *                         academics places them at (F-19). A transfer is not
 *                         a mismatch: with the snapshot's enrollment history,
 *                         an account at a school the student attended before
 *                         is expected (the old school keeps its documents).
 *                         An account with a recorded disposition (FIN-9.7) is explained
 *   BILLING_PERIOD_KEY_MISSING  an invoice with a billing-period label stores
 *                         its `billingPeriodKey` (FIN-2.5); a row written
 *                         before it is filled by
 *                         finance-backfill-billing-period-key.ts, which uses
 *                         the same predicate, so after its --apply this is 0
 *   DUPLICATE_INVOICE_NUMBER  no two invoices at a school share a number
 *   PAID_AT_INVALID       a payment's paidAt is a real date (YYYY-MM-DD or an
 *                         ISO timestamp) and not after the run's today
 *                         (FIN-3.18, F-06: "not-a-date" and 2099-01-01 were stored).
 *                         A payment with a recorded disposition (FIN-9.7) is explained
 *   SUB_PAISA_STORED      no stored money figure is finer than one paisa
 *                         (FIN-3.18, F-05: 2.78e-17 balances)
 *   OPENING_REVISION_AS_CREDIT  a downward previous-balance revision is a
 *                         negative debit, not a credit (FIN-6.7, F-04). A
 *                         credit was also counted in totalPaid as money
 *                         received; rows written before FIN-6.2 read this way.
 *                         The balance is right either way, so this needs a
 *                         recorded disposition, not a correction of the balance
 *   OPENING_EFFECTIVE_DATE_MISSING  a previous balance's ledger entries carry
 *                         effectiveDate (FIN-6.4); rows written before it are
 *                         filled by finance-backfill-opening-effective-date.ts,
 *                         which uses the same predicate, so after its --apply
 *                         this is 0 (FIN-6.5)
 *                         (FIN-2.19); one row per invoice in each group.
 *                         finance-backfill-invoice-number-claims.ts lists the
 *                         same groups and claims every other number
 *
 * The settled counter is the one figure here with no ledger behind it: it is
 * moved by payments and by their reversal. OPENING_COUNTER only bounds it;
 * OPENING_LEGS_VS_COUNTER rebuilds it from the payments themselves, so a void
 * that returned the money but not the counter (or the reverse) is named.
 *
 * Cancelled invoices are where history bites. Before the cancel-reversal fix
 * of 2026-09-24 (#502), cancel neither zeroed `amountDue` nor reversed the
 * receivable, and no backfill followed, so an invoice cancelled earlier can
 * still sit in the family's balance. A cancelled invoice that never posted
 * (a cancelled draft, or one issued before the student had a billing account)
 * owes nothing and moved no balance, which is correct and is not reported.
 *
 * Why two directions. Ledger and balance are written in one transaction, so
 * LEDGER_VS_BALANCE alone passes whenever both sides are EQUALLY wrong.
 * Credit-note apply is the live example: it lowers `invoice.amountDue` and
 * touches neither the ledger nor the account, so the ledger check is clean
 * while the family's real debt has diverged from `balance`. Only comparing
 * the balance against the documents catches it.
 *
 * And even that is not enough on its own. The payment path recomputes
 * `amountDue = grandTotal − amountPaid`, so the next payment on a credited
 * invoice ERASES the credit — after which ledger, balance and documents all
 * agree again, consistently wrong. CREDIT_NOT_REFLECTED reads the credit
 * note's own record of where it was applied, which no later write touches.
 */

import {
  expectedBillingPeriodKey,
  findDuplicateInvoiceNumbers,
  needsBillingPeriodKey,
  needsEffectiveDate,
} from './predicates';
import { checkAgreements, type AgreementCheck, type AgreementRows } from './agreements';

/** Every check reconcile() runs; the scheduled run emits a metric for each, zeros included. */
export const CHECKS = [
  'LEDGER_VS_BALANCE',
  'DOCUMENTS_VS_BALANCE',
  'OPENING_COUNTER',
  'INVOICE_IDENTITY',
  'INVOICE_NOT_POSTED',
  'CANCELLED_STILL_OWED',
  'REVERSAL_WITHOUT_DEBIT',
  'CREDIT_NOT_REFLECTED',
  'ADJUSTMENTS_VS_CREDITED',
  'COUNTER_DISCOUNT_LINES',
  'OPENING_LEGS_VS_COUNTER',
  'ACCOUNT_SCHOOL_MISMATCH',
  'BILLING_PERIOD_KEY_MISSING',
  'DUPLICATE_INVOICE_NUMBER',
  'PAID_AT_INVALID',
  'SUB_PAISA_STORED',
  'OPENING_REVISION_AS_CREDIT',
  'OPENING_EFFECTIVE_DATE_MISSING',
] as const;

/** FIN-AG.3 checks run only when reconcile() is given agreement rows (`opts.agreements`). */
export type Check = (typeof CHECKS)[number] | AgreementCheck;

export interface Violation {
  check: Check;
  tenantId: string;
  accountId?: string;
  invoiceId?: string;
  /** PAID_AT_INVALID names its payment (not a CSV column; the CLI output is unchanged). */
  paymentId?: string;
  /** OPENING_REVISION_AS_CREDIT names its ledger entry (not a CSV column), so a known one can be acknowledged. */
  entryId?: string;
  agreementId?: string;
  schoolId?: string;
  studentId?: string;
  expected: number;
  actual: number;
  detail: string;
}

export interface AccountRow {
  tenantId: string;
  accountId: string;
  schoolId: string;
  studentId: string;
  balance: number;
  openingBalance?: number;
  openingBalanceSettled?: number;
  dispositions?: Disposition[];
}

/**
 * FIN-9.7 — an owner's recorded decision on a row a check names
 * (finance-record-dispositions.ts writes it). A check that a row's
 * disposition names does not report that row again: it is explained.
 * Only ACCOUNT_SCHOOL_MISMATCH and PAID_AT_INVALID honour one. It is keyed
 * by row and check: it explains that row for that check only.
 */
export interface Disposition {
  check: string;
  decision: string;
  note?: string;
  at?: string;
  by?: string;
}

const explained = (row: { dispositions?: unknown }, check: Check): boolean =>
  Array.isArray(row.dispositions) && row.dispositions.some((d) => (d as Disposition | null)?.check === check);

export interface InvoiceRow {
  tenantId: string;
  invoiceId: string;
  invoiceNumber?: string;
  schoolId: string;
  studentId: string;
  status: string;
  grandTotal: number;
  amountPaid: number;
  amountDue: number;
  /** FIN-5.4 — every lowering of the charge: adjustments, price-reduced refunds, credit notes. */
  amountCredited?: number;
  /** FIN-5.5 — each lowering, with what caused it. */
  adjustments?: { amount: number; source: string; refId?: string }[];
  /** #1484 — present once a fee line was discounted while a payment was taken. */
  counterDiscounts?: { headerDrift?: number }[];
  lineItems?: { total: number }[];
  billingPeriod?: string;
  billingPeriodKey?: string;
  createdAt?: string;
}

export interface LedgerRow {
  tenantId: string;
  entryId?: string;
  date?: string;
  studentAccountId: string;
  entryType: string;
  referenceId?: string;
  effectiveDate?: string;
  debit: number;
  credit: number;
}

export interface CreditNoteRow {
  tenantId: string;
  creditNoteId?: string;
  appliedToInvoices?: Array<{ invoiceId: string; amount: number }>;
}

export interface PaymentRow {
  tenantId: string;
  schoolId: string;
  paymentId?: string;
  receiptNumber?: string | null;
  paidAt?: string | null;
  amount?: number;
  /** Null on a payment that spans students; each leg then names its own. */
  studentId?: string | null;
  status: string;
  applications?: Array<{ targetType: string; amount: number; studentId?: string }>;
  dispositions?: Disposition[];
}

const DEAD_STATUSES = new Set(['cancelled', 'written_off']);
const REVERSAL_ENTRY_TYPES = new Set(['adjustment', 'write_off']);
/** Sub-paisa float noise is not drift; a whole paisa is. */
const TOLERANCE = 0.005;

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function differs(a: number, b: number): boolean {
  return Math.abs(round2(a) - round2(b)) > TOLERANCE;
}

function accountKey(schoolId: string, studentId: string): string {
  return `${schoolId}#${studentId}`;
}

/** What `amountDue` must be, given the rest of the invoice. */
export function expectedAmountDue(inv: InvoiceRow): number {
  if (DEAD_STATUSES.has(inv.status)) return 0;
  return round2(Math.max(0, inv.grandTotal - inv.amountPaid - (inv.amountCredited ?? 0)));
}

/** Where academics places a student, and the schools they attended before. */
export interface StudentPlacement {
  schoolId: string;
  previousSchoolIds: string[];
}

/** Accounts at the current school and at earlier schools only: a transfer, not a mismatch. */
function explainedByHistory(schools: Iterable<string>, placement: StudentPlacement | undefined): boolean {
  if (!placement) return false;
  return [...schools].every((s) => s === placement.schoolId || placement.previousSchoolIds.includes(s));
}

/** Students with accounts at more than one school that their enrollment history explains. */
export function countTransfers(accounts: AccountRow[], studentSchools?: Map<string, StudentPlacement>): number {
  if (!studentSchools) return 0;
  const schoolsByStudent = new Map<string, Set<string>>();
  for (const a of accounts) {
    const set = schoolsByStudent.get(a.studentId) ?? new Set<string>();
    set.add(a.schoolId);
    schoolsByStudent.set(a.studentId, set);
  }
  let n = 0;
  for (const [studentId, schools] of schoolsByStudent) {
    if (schools.size > 1 && explainedByHistory(schools, studentSchools.get(studentId))) n++;
  }
  return n;
}

export function reconcile(
  accounts: AccountRow[],
  invoices: InvoiceRow[],
  ledger: LedgerRow[],
  creditNotes: CreditNoteRow[] = [],
  /** Omit to skip OPENING_LEGS_VS_COUNTER (the check needs every payment). */
  payments?: PaymentRow[],
  /** studentId → where academics places them; omit to check only multi-school accounts. */
  studentSchools?: Map<string, StudentPlacement>,
  /**
   * The latest day a paidAt may name (YYYY-MM-DD). Defaults to the UTC day
   * after the run: no school's local today is later, so this never flags a
   * payment dated by a zone ahead of UTC.
   */
  opts: { today?: string; agreements?: AgreementRows } = {},
): Violation[] {
  const violations: Violation[] = [];
  const today = opts.today ?? new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

  const schoolsByStudent = new Map<string, Set<string>>();
  for (const a of accounts) {
    const set = schoolsByStudent.get(a.studentId) ?? new Set<string>();
    set.add(a.schoolId);
    schoolsByStudent.set(a.studentId, set);
  }
  for (const a of accounts) {
    if (explained(a, 'ACCOUNT_SCHOOL_MISMATCH')) continue;
    const schools = schoolsByStudent.get(a.studentId)!;
    const placement = studentSchools?.get(a.studentId);
    if (schools.size > 1 && !explainedByHistory(schools, placement)) {
      violations.push({
        check: 'ACCOUNT_SCHOOL_MISMATCH',
        tenantId: a.tenantId,
        accountId: a.accountId,
        schoolId: a.schoolId,
        studentId: a.studentId,
        expected: 1,
        actual: schools.size,
        detail:
          `the student has billing accounts at ${schools.size} schools (${[...schools].sort().join(' ')})` +
          (placement ? '; their enrollment history does not explain it' : ''),
      });
    }
    if (placement && placement.schoolId !== a.schoolId && !placement.previousSchoolIds.includes(a.schoolId)) {
      violations.push({
        check: 'ACCOUNT_SCHOOL_MISMATCH',
        tenantId: a.tenantId,
        accountId: a.accountId,
        schoolId: a.schoolId,
        studentId: a.studentId,
        expected: 0,
        actual: 1,
        detail: `academics places the student at school ${placement.schoolId}, and they never attended this account's school`,
      });
    }
  }

  // Only a completed payment still holds its previous-balance legs: a void or
  // a refund (full only, for such payments) returns them to the account.
  const settledByAccount = new Map<string, number>();
  for (const pay of payments ?? []) {
    if (pay.status !== 'completed') continue;
    for (const app of pay.applications ?? []) {
      if (app.targetType !== 'opening_balance') continue;
      const studentId = app.studentId ?? pay.studentId;
      if (!studentId) continue;
      const key = accountKey(pay.schoolId, studentId);
      settledByAccount.set(key, (settledByAccount.get(key) ?? 0) + app.amount);
    }
  }

  const creditedByInvoice = new Map<string, number>();
  for (const note of creditNotes) {
    for (const app of note.appliedToInvoices ?? []) {
      creditedByInvoice.set(app.invoiceId, (creditedByInvoice.get(app.invoiceId) ?? 0) + app.amount);
    }
  }
  const invoiceById = new Map(invoices.map((inv) => [inv.invoiceId, inv]));
  for (const [invoiceId, applied] of creditedByInvoice) {
    const inv = invoiceById.get(invoiceId);
    // amountCredited also carries charge adjustments and price-reduced
    // refunds, so only the credit-note share is compared when it is listed.
    const recorded = inv?.adjustments
      ? inv.adjustments.filter((a) => a.source === 'credit_note').reduce((sum, a) => sum + a.amount, 0)
      : inv?.amountCredited ?? 0;
    if (differs(recorded, applied)) {
      violations.push({
        check: 'CREDIT_NOT_REFLECTED',
        tenantId: inv?.tenantId ?? creditNotes[0]?.tenantId ?? '',
        invoiceId,
        schoolId: inv?.schoolId,
        studentId: inv?.studentId,
        expected: round2(applied),
        actual: round2(recorded),
        detail: inv
          ? `credit notes applied ${round2(applied)} to ${inv.invoiceNumber ?? invoiceId}, which records ` +
            `${round2(recorded)} — a later payment recomputing amountDue would have erased the difference`
          : `credit applied to invoice ${invoiceId}, which does not exist`,
      });
    }
  }

  const ledgerByAccount = new Map<string, LedgerRow[]>();
  const postedInvoiceIds = new Set<string>();
  // Cancel and write-off reverse a posted invoice with a NEGATIVE debit that
  // references it (invoices.service.ts update()).
  const reversedByInvoice = new Map<string, number>();
  for (const e of ledger) {
    const list = ledgerByAccount.get(e.studentAccountId) ?? [];
    list.push(e);
    ledgerByAccount.set(e.studentAccountId, list);
    if (e.entryType === 'invoice' && e.referenceId) postedInvoiceIds.add(e.referenceId);
    if (REVERSAL_ENTRY_TYPES.has(e.entryType) && e.referenceId && (e.debit ?? 0) < 0) {
      reversedByInvoice.set(e.referenceId, (reversedByInvoice.get(e.referenceId) ?? 0) + e.debit);
    }
  }

  const invoicesByAccount = new Map<string, InvoiceRow[]>();
  for (const inv of invoices) {
    if (inv.status === 'draft') continue;
    const key = accountKey(inv.schoolId, inv.studentId);
    const list = invoicesByAccount.get(key) ?? [];
    list.push(inv);
    invoicesByAccount.set(key, list);

    const dead = DEAD_STATUSES.has(inv.status);
    const posted = postedInvoiceIds.has(inv.invoiceId);
    const reversal = reversedByInvoice.get(inv.invoiceId);

    if (dead && posted && reversal === undefined && inv.amountDue > TOLERANCE) {
      violations.push({
        check: 'CANCELLED_STILL_OWED',
        tenantId: inv.tenantId,
        invoiceId: inv.invoiceId,
        schoolId: inv.schoolId,
        studentId: inv.studentId,
        expected: 0,
        actual: round2(inv.amountDue),
        detail:
          `${inv.invoiceNumber ?? inv.invoiceId} (${inv.status}) posted to the ledger and was never ` +
          `reversed: the balance still counts its ${round2(inv.amountDue)} outstanding. Invoices ` +
          `cancelled before the cancel-reversal fix (2026-09-24) read this way`,
      });
    } else if (dead && !posted && reversal !== undefined) {
      violations.push({
        check: 'REVERSAL_WITHOUT_DEBIT',
        tenantId: inv.tenantId,
        invoiceId: inv.invoiceId,
        schoolId: inv.schoolId,
        studentId: inv.studentId,
        expected: 0,
        actual: round2(reversal),
        detail:
          `${inv.invoiceNumber ?? inv.invoiceId} (${inv.status}) was reversed by ${round2(reversal)} ` +
          `but never posted: the balance is lowered by money it never counted`,
      });
    }

    const expected = expectedAmountDue(inv);
    const stillOwed = dead && posted && reversal === undefined;
    if (!stillOwed && differs(inv.amountDue, expected)) {
      violations.push({
        check: 'INVOICE_IDENTITY',
        tenantId: inv.tenantId,
        invoiceId: inv.invoiceId,
        schoolId: inv.schoolId,
        studentId: inv.studentId,
        expected,
        actual: round2(inv.amountDue),
        detail:
          `${inv.invoiceNumber ?? inv.invoiceId} (${inv.status}): grandTotal ${inv.grandTotal} ` +
          `− amountPaid ${inv.amountPaid}` +
          (inv.amountCredited ? ` − amountCredited ${inv.amountCredited}` : '') +
          ` ≠ amountDue — a credit applied without a recorded amountCredited reads this way`,
      });
    }

    if (inv.adjustments) {
      const itemised = inv.adjustments.reduce((sum, a) => sum + a.amount, 0);
      if (differs(itemised, inv.amountCredited ?? 0)) {
        violations.push({
          check: 'ADJUSTMENTS_VS_CREDITED',
          tenantId: inv.tenantId,
          invoiceId: inv.invoiceId,
          schoolId: inv.schoolId,
          studentId: inv.studentId,
          expected: round2(itemised),
          actual: round2(inv.amountCredited ?? 0),
          detail:
            `${inv.invoiceNumber ?? inv.invoiceId}: ${inv.adjustments.length} adjustment(s) total ${round2(itemised)} ` +
            `but amountCredited is ${round2(inv.amountCredited ?? 0)}`,
        });
      }
    }

    if (inv.counterDiscounts && inv.counterDiscounts.length > 0 && inv.lineItems) {
      // A drift the invoice carried before its first discount is not this check's.
      const lines = round2(inv.lineItems.reduce((sum, li) => sum + li.total, 0) + (inv.counterDiscounts[0].headerDrift ?? 0));
      if (differs(lines, inv.grandTotal)) {
        violations.push({
          check: 'COUNTER_DISCOUNT_LINES',
          tenantId: inv.tenantId,
          invoiceId: inv.invoiceId,
          schoolId: inv.schoolId,
          studentId: inv.studentId,
          expected: lines,
          actual: round2(inv.grandTotal),
          detail: `${inv.invoiceNumber ?? inv.invoiceId}: its lines add up to ${lines} but grandTotal is ${round2(inv.grandTotal)}`,
        });
      }
    }

    if (!dead && !posted) {
      violations.push({
        check: 'INVOICE_NOT_POSTED',
        tenantId: inv.tenantId,
        invoiceId: inv.invoiceId,
        schoolId: inv.schoolId,
        studentId: inv.studentId,
        expected: round2(inv.grandTotal),
        actual: 0,
        detail:
          `${inv.invoiceNumber ?? inv.invoiceId} (${inv.status}) has no 'invoice' ledger debit — ` +
          `issued while the student had no billing account, so no balance reflects it`,
      });
    }
  }

  for (const a of accounts) {
    const entries = ledgerByAccount.get(a.accountId) ?? [];
    const ledgerSum = round2(entries.reduce((s, e) => s + (e.debit ?? 0) - (e.credit ?? 0), 0));
    if (differs(ledgerSum, a.balance)) {
      violations.push({
        check: 'LEDGER_VS_BALANCE',
        tenantId: a.tenantId,
        accountId: a.accountId,
        schoolId: a.schoolId,
        studentId: a.studentId,
        expected: ledgerSum,
        actual: round2(a.balance),
        detail: `${entries.length} ledger entries sum to ${ledgerSum}; balance moved without a matching ledger row, or the reverse`,
      });
    }

    const opening = a.openingBalance;
    const settled = a.openingBalanceSettled;
    if (settled !== undefined && opening === undefined) {
      violations.push({
        check: 'OPENING_COUNTER',
        tenantId: a.tenantId,
        accountId: a.accountId,
        schoolId: a.schoolId,
        studentId: a.studentId,
        expected: 0,
        actual: settled,
        detail: 'openingBalanceSettled is set but the account has no openingBalance',
      });
    } else if (opening !== undefined && settled !== undefined && (settled < 0 || settled - opening > TOLERANCE)) {
      violations.push({
        check: 'OPENING_COUNTER',
        tenantId: a.tenantId,
        accountId: a.accountId,
        schoolId: a.schoolId,
        studentId: a.studentId,
        expected: opening,
        actual: settled,
        detail: `openingBalanceSettled ${settled} is outside [0, openingBalance ${opening}]`,
      });
    }

    if (payments) {
      const fromPayments = round2(settledByAccount.get(accountKey(a.schoolId, a.studentId)) ?? 0);
      if (differs(fromPayments, settled ?? 0)) {
        violations.push({
          check: 'OPENING_LEGS_VS_COUNTER',
          tenantId: a.tenantId,
          accountId: a.accountId,
          schoolId: a.schoolId,
          studentId: a.studentId,
          expected: fromPayments,
          actual: round2(settled ?? 0),
          detail:
            `completed payments settled ${fromPayments} of this account's previous balance; ` +
            `the account's counter says ${round2(settled ?? 0)}, so the remaining balance is off by the difference`,
        });
      }
    }

    // Only invoices whose debit actually reached the ledger are part of the
    // balance; unposted ones are reported once, above, not double-counted here.
    const posted = (invoicesByAccount.get(accountKey(a.schoolId, a.studentId)) ?? [])
      .filter((inv) => postedInvoiceIds.has(inv.invoiceId));
    const owedOnDocuments = round2(
      posted.reduce((s, inv) => s + inv.amountDue, 0) + Math.max(0, (opening ?? 0) - (settled ?? 0)),
    );
    if (differs(owedOnDocuments, a.balance)) {
      violations.push({
        check: 'DOCUMENTS_VS_BALANCE',
        tenantId: a.tenantId,
        accountId: a.accountId,
        schoolId: a.schoolId,
        studentId: a.studentId,
        expected: owedOnDocuments,
        actual: round2(a.balance),
        detail:
          `${posted.length} posted invoices + remaining opening balance say ${owedOnDocuments}; ` +
          `the account says ${round2(a.balance)}`,
      });
    }
  }

  for (const inv of invoices) {
    if (!needsBillingPeriodKey(inv)) continue;
    violations.push({
      check: 'BILLING_PERIOD_KEY_MISSING',
      tenantId: inv.tenantId,
      invoiceId: inv.invoiceId,
      schoolId: inv.schoolId,
      studentId: inv.studentId,
      expected: 1,
      actual: 0,
      detail:
        `${inv.invoiceNumber ?? inv.invoiceId} is billed for "${inv.billingPeriod}" but stores no billingPeriodKey ` +
        `(expected "${expectedBillingPeriodKey(inv)}"); finance-backfill-billing-period-key.ts fills it`,
    });
  }

  for (const group of findDuplicateInvoiceNumbers(invoices)) {
    for (const inv of group.invoices) {
      violations.push({
        check: 'DUPLICATE_INVOICE_NUMBER',
        tenantId: group.tenantId,
        invoiceId: inv.invoiceId,
        schoolId: group.schoolId,
        studentId: inv.studentId,
        expected: 1,
        actual: group.invoices.length,
        detail:
          `${group.invoiceNumber} is held by ${group.invoices.length} invoices at this school ` +
          `(${group.invoices.map((i) => i.invoiceId).join(' ')})`,
      });
    }
  }

  violations.push(
    ...paidAtInvalid(payments ?? [], today),
    ...subPaisaStored(accounts, invoices, ledger, payments ?? []),
    ...openingRevisionAsCredit(accounts, ledger),
    ...openingEffectiveDateMissing(accounts, ledger),
  );

  if (opts.agreements) violations.push(...checkAgreements(opts.agreements));
  return violations;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}($|T)/;

/** FIN-3.18 — paidAt must name a real day, not after `today` (YYYY-MM-DD). */
export function paidAtInvalid(payments: PaymentRow[], today: string): Violation[] {
  const out: Violation[] = [];
  for (const p of payments) {
    if (p.paidAt === undefined || p.paidAt === null) continue;
    if (explained(p, 'PAID_AT_INVALID')) continue;
    const valid = typeof p.paidAt === 'string' && ISO_DATE.test(p.paidAt) && !Number.isNaN(Date.parse(p.paidAt));
    const day = valid ? p.paidAt.slice(0, 10) : undefined;
    if (valid && day! <= today) continue;
    out.push({
      check: 'PAID_AT_INVALID',
      tenantId: p.tenantId,
      paymentId: p.paymentId,
      schoolId: p.schoolId,
      studentId: p.studentId ?? undefined,
      expected: 0,
      actual: 1,
      detail: valid
        ? `payment ${p.receiptNumber ?? p.paymentId ?? '?'} (${p.status}) has paidAt ${p.paidAt}, after ${today}`
        : `payment ${p.receiptNumber ?? p.paymentId ?? '?'} (${p.status}) has paidAt ${JSON.stringify(p.paidAt)}, not a date`,
    });
  }
  return out;
}

/** True when n is a whole number of paisa (float noise from x*100 tolerated). */
export function isWholePaisa(n: unknown): boolean {
  if (typeof n !== 'number' || !Number.isFinite(n)) return true;
  return Number.isInteger(Number((n * 100).toPrecision(12)));
}

/** FIN-3.18 — every stored money figure is whole paisa. */
export function subPaisaStored(
  accounts: AccountRow[],
  invoices: InvoiceRow[],
  ledger: LedgerRow[],
  payments: PaymentRow[],
): Violation[] {
  const out: Violation[] = [];
  const check = (row: Record<string, unknown>, fields: string[], ids: Partial<Violation>, label: string) => {
    const bad = fields.filter((f) => !isWholePaisa(row[f]));
    if (bad.length === 0) return;
    out.push({
      check: 'SUB_PAISA_STORED',
      tenantId: String(row.tenantId ?? ''),
      ...ids,
      expected: 0,
      actual: bad.length,
      detail: `${label}: ${bad.map((f) => `${f}=${row[f]}`).join(' ')}`,
    });
  };
  for (const a of accounts) {
    check(a as unknown as Record<string, unknown>, ['balance', 'totalPaid', 'openingBalance', 'openingBalanceSettled'],
      { accountId: a.accountId, schoolId: a.schoolId, studentId: a.studentId }, `account ${a.accountId}`);
  }
  for (const i of invoices) {
    check(i as unknown as Record<string, unknown>, ['grandTotal', 'amountPaid', 'amountDue', 'amountCredited'],
      { invoiceId: i.invoiceId, schoolId: i.schoolId, studentId: i.studentId }, `invoice ${i.invoiceNumber ?? i.invoiceId}`);
  }
  for (const e of ledger) {
    check(e as unknown as Record<string, unknown>, ['debit', 'credit'],
      { accountId: e.studentAccountId }, `ledger entry of account ${e.studentAccountId}`);
  }
  for (const p of payments) {
    check(p as unknown as Record<string, unknown>, ['amount'],
      { schoolId: p.schoolId, studentId: p.studentId ?? undefined }, `payment ${p.receiptNumber ?? p.paymentId ?? '?'}`);
  }
  return out;
}

/** FIN-6.7 (F-04) — a previous-balance revision posted as a credit. */
export function openingRevisionAsCredit(accounts: AccountRow[], ledger: LedgerRow[]): Violation[] {
  const byId = new Map(accounts.map((a) => [a.accountId, a]));
  const out: Violation[] = [];
  for (const e of ledger) {
    if (e.entryType !== 'adjustment' || !e.referenceId?.startsWith('OPENING#') || !((e.credit ?? 0) > 0)) continue;
    const a = byId.get(e.studentAccountId);
    out.push({
      check: 'OPENING_REVISION_AS_CREDIT',
      tenantId: e.tenantId,
      accountId: e.studentAccountId,
      entryId: e.entryId,
      schoolId: a?.schoolId,
      studentId: a?.studentId,
      expected: 0,
      actual: round2(e.credit),
      detail:
        `previous-balance revision ${e.entryId ?? '?'}${e.date ? ` on ${e.date}` : ''} lowered the balance by ` +
        `${round2(e.credit)} as a credit, so totalPaid counts it as received; a revision is a negative debit since FIN-6.2`,
    });
  }
  return out;
}

/** FIN-6.5 — a previous-balance ledger entry without effectiveDate. */
export function openingEffectiveDateMissing(accounts: AccountRow[], ledger: LedgerRow[]): Violation[] {
  const byId = new Map(accounts.map((a) => [a.accountId, a]));
  return ledger.filter(needsEffectiveDate).map((e) => ({
    check: 'OPENING_EFFECTIVE_DATE_MISSING' as const,
    tenantId: e.tenantId,
    accountId: e.studentAccountId,
    schoolId: byId.get(e.studentAccountId)?.schoolId,
    studentId: byId.get(e.studentAccountId)?.studentId,
    expected: 1,
    actual: 0,
    detail:
      `${e.entryType} entry ${e.entryId ?? '?'} of the previous balance has no effectiveDate; ` +
      'finance-backfill-opening-effective-date.ts fills it',
  }));
}

/** Count credit notes that have been applied to at least one invoice. */
export function countAppliedCreditNotes(notes: CreditNoteRow[]): number {
  return notes.filter((n) => Array.isArray(n.appliedToInvoices) && n.appliedToInvoices.length > 0).length;
}

export function csvRow(values: (string | number | undefined)[]): string {
  return values
    .map((v) => {
      const s = v === undefined || v === null ? '' : String(v);
      return s.includes(',') || s.includes('"') ? `"${s.replace(/"/g, '""')}"` : s;
    })
    .join(',');
}

export const CSV_HEADER = [
  'check', 'tenantId', 'accountId', 'invoiceId', 'schoolId', 'studentId',
  'expected', 'actual', 'delta', 'detail',
];

export function violationToCsv(v: Violation): string {
  return csvRow([
    v.check, v.tenantId, v.accountId, v.invoiceId, v.schoolId, v.studentId,
    v.expected, v.actual, round2(v.actual - v.expected), v.detail,
  ]);
}

/**
 * Reads the academics snapshot: [{ studentId, schoolId, previousSchoolIds? }]
 * or { [studentId]: schoolId | { schoolId, previousSchoolIds? } }.
 */
export function parseStudentSchools(text: string): Map<string, StudentPlacement> {
  const raw = JSON.parse(text);
  const entries: Array<[unknown, unknown, unknown]> = Array.isArray(raw)
    ? raw.map((r) => [r?.studentId, r?.schoolId, r?.previousSchoolIds])
    : Object.entries(raw ?? {}).map(([studentId, v]) =>
        typeof v === 'string' ? [studentId, v, undefined] : [studentId, (v as any)?.schoolId, (v as any)?.previousSchoolIds],
      );
  const out = new Map<string, StudentPlacement>();
  for (const [studentId, schoolId, previous] of entries) {
    if (typeof studentId !== 'string' || typeof schoolId !== 'string') {
      throw new Error('student-schools file: every entry needs a string studentId and schoolId');
    }
    if (previous !== undefined && (!Array.isArray(previous) || previous.some((p) => typeof p !== 'string'))) {
      throw new Error('student-schools file: previousSchoolIds must be an array of school ids');
    }
    out.set(studentId, { schoolId, previousSchoolIds: (previous as string[] | undefined) ?? [] });
  }
  return out;
}
