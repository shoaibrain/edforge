/**
 * Balance reconciliation — the invariants, and why each one is needed.
 *
 * Each scenario below is built the way the service actually writes it: an
 * issued invoice posts an 'invoice' debit; a payment posts a credit and moves
 * `amountPaid`/`amountDue`; a cancel posts a NEGATIVE debit of the
 * outstanding `amountDue`; an opening balance posts an 'opening_balance'
 * debit; and credit-note apply lowers `amountDue` and touches nothing else.
 *
 * The cases that matter most are the ones where a single check is blind:
 *   - a credit note leaves LEDGER_VS_BALANCE clean (both sides unaware);
 *   - a payment after a credit leaves EVERY balance check clean (the credit
 *     is erased and the books agree again) — only CREDIT_NOT_REFLECTED sees it.
 *
 * Run via: `npm run test:scripts`
 */

import {
  reconcile,
  paidAtInvalid,
  subPaisaStored,
  openingRevisionAsCredit,
  openingEffectiveDateMissing,
  isWholePaisa,
  expectedAmountDue,
  parseArgs,
  parseStudentSchools,
  countTransfers,
  csvRow,
  violationToCsv,
  countAppliedCreditNotes,
  loadRows,
  round2,
  type AccountRow,
  type InvoiceRow,
  type LedgerRow,
  type CreditNoteRow,
  type PaymentRow,
  type Check,
} from './finance-balance-reconciliation';
import { needsEffectiveDate } from './finance-backfill-opening-effective-date';

const T = 'tenant-1';
const SCHOOL = 'school-1';
const STUDENT = 'student-1';
const ACC = 'acc-1';

function account(over: Partial<AccountRow> = {}): AccountRow {
  return { tenantId: T, accountId: ACC, schoolId: SCHOOL, studentId: STUDENT, balance: 0, ...over };
}

function invoice(over: Partial<InvoiceRow> = {}): InvoiceRow {
  return {
    tenantId: T,
    invoiceId: 'inv-1',
    invoiceNumber: 'INV-0001',
    schoolId: SCHOOL,
    studentId: STUDENT,
    status: 'issued',
    grandTotal: 4100,
    amountPaid: 0,
    amountDue: 4100,
    ...over,
  };
}

/** A previous balance's own entries carry their as-of date, as written since FIN-6.4. */
function entry(entryType: string, debit: number, credit = 0, referenceId?: string): LedgerRow {
  const row: LedgerRow = { tenantId: T, studentAccountId: ACC, entryType, referenceId, debit, credit };
  return needsEffectiveDate(row) ? { ...row, effectiveDate: '2026-04-12' } : row;
}

function checks(v: { check: Check }[]): Check[] {
  return v.map((x) => x.check).sort();
}

// ============================================================================
// A healthy account passes every check
// ============================================================================

describe('reconcile — consistent books', () => {
  it('passes the pilot scenario: paper arrears + a part-paid Kartik invoice', () => {
    // Opening 22,550 set; Kartik 4,100 issued; 3,000 paid against the invoice.
    const v = reconcile(
      [account({ balance: 23650, openingBalance: 22550, openingBalanceSettled: 0 })],
      [invoice({ status: 'partially_paid', amountPaid: 3000, amountDue: 1100 })],
      [
        entry('opening_balance', 22550),
        entry('invoice', 4100, 0, 'inv-1'),
        entry('payment', 0, 3000, 'pay-1'),
      ],
    );
    expect(v).toEqual([]);
  });

  it('passes when a payment overflows into the opening balance (the PD waterfall)', () => {
    // 4,100 invoice paid in full + 5,000 of a 22,550 carry-forward settled.
    const v = reconcile(
      [account({ balance: 17550, openingBalance: 22550, openingBalanceSettled: 5000 })],
      [invoice({ status: 'paid', amountPaid: 4100, amountDue: 0 })],
      [
        entry('opening_balance', 22550),
        entry('invoice', 4100, 0, 'inv-1'),
        entry('payment', 0, 4100, 'pay-1'),
        entry('payment', 0, 5000, 'pay-1'),
      ],
    );
    expect(v).toEqual([]);
  });

  it('passes an opening-balance revision (an adjustment row carries the delta)', () => {
    // Set at 6,500, revised to 5,000: opening 6,500 debit + −1,500 adjustment.
    const v = reconcile(
      [account({ balance: 5000, openingBalance: 5000, openingBalanceSettled: 0 })],
      [],
      [entry('opening_balance', 6500), entry('adjustment', -1500)],
    );
    expect(v).toEqual([]);
  });

  it('passes a cancelled issued invoice (negative debit of the outstanding amount)', () => {
    const v = reconcile(
      [account({ balance: 0 })],
      [invoice({ status: 'cancelled', amountDue: 0 })],
      [entry('invoice', 4100, 0, 'inv-1'), entry('adjustment', -4100, 0, 'inv-1')],
    );
    expect(v).toEqual([]);
  });

  it('passes an account that has never been touched', () => {
    expect(reconcile([account()], [], [])).toEqual([]);
  });

  it('passes empty input', () => {
    expect(reconcile([], [], [])).toEqual([]);
  });

  it('ignores drafts entirely — they post nothing and owe nothing yet', () => {
    const v = reconcile([account()], [invoice({ status: 'draft' })], []);
    expect(v).toEqual([]);
  });

  it('does not report float noise as drift', () => {
    // 0.3 − 0.1 − 0.2 is 5.55e-17 in binary floating point, and 0.1 + 0.2 is
    // 0.30000000000000004. A real two-part payment of a 0.30 invoice must not
    // read as a paisa of drift in either the ledger sum or the identity.
    expect(0.3 - 0.1 - 0.2).not.toBe(0);
    const v = reconcile(
      [account({ balance: 0 })],
      [invoice({ status: 'paid', grandTotal: 0.3, amountPaid: 0.1 + 0.2, amountDue: 0 })],
      [
        entry('invoice', 0.3, 0, 'inv-1'),
        entry('payment', 0, 0.1, 'pay-1'),
        entry('payment', 0, 0.2, 'pay-2'),
      ],
    );
    expect(v).toEqual([]);
  });
});

// ============================================================================
// Each check catches its own failure
// ============================================================================

describe('reconcile — LEDGER_VS_BALANCE', () => {
  it('fires when the balance moved without a matching ledger row', () => {
    const v = reconcile(
      [account({ balance: 4100 })],
      [invoice({ status: 'issued', amountDue: 3600 })],
      [entry('invoice', 3600, 0, 'inv-1')],
    );
    const hit = v.find((x) => x.check === 'LEDGER_VS_BALANCE')!;
    expect(hit).toMatchObject({ expected: 3600, actual: 4100, accountId: ACC });
  });

  it('only sums ledger rows belonging to this account', () => {
    const other = { ...entry('invoice', 9999, 0, 'inv-x'), studentAccountId: 'acc-other' };
    const v = reconcile(
      [account({ balance: 4100 })],
      [invoice()],
      [entry('invoice', 4100, 0, 'inv-1'), other],
    );
    expect(v.filter((x) => x.check === 'LEDGER_VS_BALANCE')).toEqual([]);
  });
});

describe('reconcile — OPENING_COUNTER', () => {
  it('fires when more has been settled than was ever owed', () => {
    const v = reconcile(
      [account({ balance: 0, openingBalance: 5000, openingBalanceSettled: 6000 })],
      [],
      [entry('opening_balance', 5000), entry('payment', 0, 5000)],
    );
    expect(checks(v)).toContain('OPENING_COUNTER');
  });

  it('fires on a negative settled counter', () => {
    const v = reconcile(
      [account({ balance: 5000, openingBalance: 5000, openingBalanceSettled: -1 })],
      [],
      [entry('opening_balance', 5000)],
    );
    expect(checks(v)).toContain('OPENING_COUNTER');
  });

  it('fires when a settled counter exists with no opening balance', () => {
    const v = reconcile([account({ openingBalanceSettled: 100 })], [], []);
    expect(checks(v)).toContain('OPENING_COUNTER');
  });

  it('accepts a fully settled carry-forward', () => {
    const v = reconcile(
      [account({ balance: 0, openingBalance: 5000, openingBalanceSettled: 5000 })],
      [],
      [entry('opening_balance', 5000), entry('payment', 0, 5000)],
    );
    expect(v).toEqual([]);
  });
});

describe('reconcile — INVOICE_NOT_POSTED', () => {
  it('fires for an invoice issued while the student had no billing account', () => {
    // issue()'s no-account branch writes the invoice with no ledger debit.
    const v = reconcile([], [invoice()], []);
    expect(v).toEqual([
      expect.objectContaining({ check: 'INVOICE_NOT_POSTED', invoiceId: 'inv-1', expected: 4100 }),
    ]);
  });

  it('is reported once, not double-counted as balance drift', () => {
    // Account exists but this invoice never posted: the balance (0) correctly
    // excludes it, so DOCUMENTS_VS_BALANCE must not fire as well.
    const v = reconcile([account({ balance: 0 })], [invoice()], []);
    expect(checks(v)).toEqual(['INVOICE_NOT_POSTED']);
  });

  it('does not fire for a cancelled draft: it never posted and owes nothing', () => {
    // cancelDraftInvoice flips status to 'cancelled' and zeroes amountDue;
    // no ledger row is ever written. Bulk "cancel drafts" produces these.
    const v = reconcile([account({ balance: 0 })], [invoice({ status: 'cancelled', amountDue: 0 })], []);
    expect(v).toEqual([]);
  });

  it('does not fire for an invoice issued without an account and then cancelled', () => {
    const v = reconcile([], [invoice({ status: 'cancelled', amountDue: 0 })], []);
    expect(v).toEqual([]);
  });
});

/**
 * Before #502 (2026-09-24) cancel flipped the status and touched nothing else:
 * `amountDue` kept its value and the posted receivable stayed on the ledger.
 * No backfill followed, so those invoices are still in the balance. Account
 * level checks agree with them (the stale document and the stale balance say
 * the same thing), so only a per-invoice check can name them.
 */
describe('reconcile — cancelled invoices', () => {
  it('names a posted, never-reversed cancel as still owed, once', () => {
    const v = reconcile(
      [account({ balance: 4100 })],
      [invoice({ status: 'cancelled', amountDue: 4100 })],
      [entry('invoice', 4100, 0, 'inv-1')],
    );
    expect(v).toEqual([
      expect.objectContaining({ check: 'CANCELLED_STILL_OWED', invoiceId: 'inv-1', expected: 0, actual: 4100 }),
    ]);
  });

  it('reports the outstanding part of a part-paid cancel, not the invoice total', () => {
    const v = reconcile(
      [account({ balance: 3100 })],
      [invoice({ status: 'written_off', amountPaid: 1000, amountDue: 3100 })],
      [entry('invoice', 4100, 0, 'inv-1'), entry('payment', 0, 1000, 'pay-1')],
    );
    expect(v).toEqual([expect.objectContaining({ check: 'CANCELLED_STILL_OWED', actual: 3100 })]);
  });

  it('does not count a positive adjustment as the reversal', () => {
    const v = reconcile(
      [account({ balance: 4600 })],
      [invoice({ status: 'cancelled', amountDue: 4100 })],
      [entry('invoice', 4100, 0, 'inv-1'), entry('adjustment', 500, 0, 'inv-1')],
    );
    expect(checks(v)).toContain('CANCELLED_STILL_OWED');
  });

  it('flags a reversal of an invoice that never posted, which lowers the balance below the truth', () => {
    // Issued with no account (no debit), account created later, then cancelled
    // after #502: the cancel reverses money the balance never counted.
    const v = reconcile(
      [account({ balance: -4100 })],
      [invoice({ status: 'cancelled', amountDue: 0 })],
      [entry('adjustment', -4100, 0, 'inv-1')],
    );
    expect(checks(v)).toEqual(['DOCUMENTS_VS_BALANCE', 'REVERSAL_WITHOUT_DEBIT']);
    expect(v.find((x) => x.check === 'REVERSAL_WITHOUT_DEBIT')).toMatchObject({ actual: -4100 });
  });

  it('reports only the stale document for a cancel that never posted', () => {
    // A draft cancelled before #502 kept its amountDue; no balance moved.
    const v = reconcile([account({ balance: 0 })], [invoice({ status: 'cancelled', amountDue: 4100 })], []);
    expect(v).toEqual([expect.objectContaining({ check: 'INVOICE_IDENTITY', expected: 0, actual: 4100 })]);
  });
});

describe('expectedAmountDue', () => {
  it('is grandTotal − amountPaid for a live invoice', () => {
    expect(expectedAmountDue(invoice({ amountPaid: 1000 }))).toBe(3100);
  });

  it('is zero for cancelled and written-off invoices', () => {
    expect(expectedAmountDue(invoice({ status: 'cancelled' }))).toBe(0);
    expect(expectedAmountDue(invoice({ status: 'written_off' }))).toBe(0);
  });

  it('never goes negative', () => {
    expect(expectedAmountDue(invoice({ amountPaid: 5000 }))).toBe(0);
  });

  it('subtracts a recorded credit, so the check survives the fix', () => {
    expect(expectedAmountDue(invoice({ amountCredited: 1000 }))).toBe(3100);
  });
});

// ============================================================================
// The credit-note defect, at each stage of its life
// ============================================================================

describe('reconcile — credit notes', () => {
  const note = (amount: number): CreditNoteRow => ({
    tenantId: T,
    creditNoteId: 'cn-1',
    appliedToInvoices: [{ invoiceId: 'inv-1', amount }],
  });

  /**
   * Stage 1 — credit applied. amountDue 4,100 → 3,100; ledger and balance
   * untouched at 4,100. The LEDGER check is BLIND here: both sides are equally
   * unaware of the credit. This is the reason the documents check exists.
   */
  it('is invisible to LEDGER_VS_BALANCE alone', () => {
    const v = reconcile(
      [account({ balance: 4100 })],
      [invoice({ amountDue: 3100 })],
      [entry('invoice', 4100, 0, 'inv-1')],
      [note(1000)],
    );
    expect(checks(v)).toEqual(['CREDIT_NOT_REFLECTED', 'DOCUMENTS_VS_BALANCE', 'INVOICE_IDENTITY']);
    expect(v.map((x) => x.check)).not.toContain('LEDGER_VS_BALANCE');
  });

  /**
   * Stage 2 — the parent pays the 3,100 the invoice showed. The payment path
   * recomputes amountDue = 4,100 − 3,100 = 1,000: the credit is ERASED and the
   * family is re-billed what was waived. Ledger, balance and documents now
   * agree again — consistently wrong — so every balance check passes. Only the
   * credit note's own record still knows.
   */
  it('stays detectable after a payment erases it', () => {
    const v = reconcile(
      [account({ balance: 1000 })],
      [invoice({ status: 'partially_paid', amountPaid: 3100, amountDue: 1000 })],
      [entry('invoice', 4100, 0, 'inv-1'), entry('payment', 0, 3100, 'pay-1')],
      [note(1000)],
    );
    expect(checks(v)).toEqual(['CREDIT_NOT_REFLECTED']);
    expect(v[0]).toMatchObject({ expected: 1000, actual: 0, invoiceId: 'inv-1' });
  });

  /**
   * Stage 3 — instead of paying, the invoice is cancelled. Cancel reverses only
   * the post-credit amountDue (3,100), so 1,000 stays on the account for an
   * invoice that no longer exists.
   */
  it('strands money on the account when a credited invoice is cancelled', () => {
    const v = reconcile(
      [account({ balance: 1000 })],
      [invoice({ status: 'cancelled', amountDue: 0 })],
      [entry('invoice', 4100, 0, 'inv-1'), entry('adjustment', -3100, 0, 'inv-1')],
      [note(1000)],
    );
    expect(checks(v)).toEqual(['CREDIT_NOT_REFLECTED', 'DOCUMENTS_VS_BALANCE']);
    expect(v.find((x) => x.check === 'DOCUMENTS_VS_BALANCE')).toMatchObject({ expected: 0, actual: 1000 });
  });

  it('passes once the invoice records the credit (the shape S0.2 introduces)', () => {
    // Post-fix: amountCredited recorded, ledger credit posted, balance lowered.
    const v = reconcile(
      [account({ balance: 3100 })],
      [invoice({ amountDue: 3100, amountCredited: 1000 })],
      [entry('invoice', 4100, 0, 'inv-1'), entry('credit_note', 0, 1000, 'cn-1')],
      [note(1000)],
    );
    expect(v).toEqual([]);
  });

  it('FIN-5.11: compares only the credit-note share when the invoice lists its adjustments', () => {
    // 4,100 invoice: a 500 charge adjustment, then a 1,000 credit note.
    const clean = reconcile(
      [account({ balance: 2600 })],
      [invoice({
        amountDue: 2600,
        amountCredited: 1500,
        adjustments: [
          { amount: 500, source: 'charge_adjustment' },
          { amount: 1000, source: 'credit_note', refId: 'cn-1' },
        ],
      })],
      [entry('invoice', 4100, 0, 'inv-1'), entry('adjustment', -500, 0, 'inv-1'), entry('adjustment', -1000, 0, 'inv-1')],
      [note(1000)],
    );
    expect(clean).toEqual([]);

    // The same 1,000 recorded as a plain adjustment is not the credit note's.
    const v = reconcile(
      [account({ balance: 3100 })],
      [invoice({ amountDue: 3100, amountCredited: 1000, adjustments: [{ amount: 1000, source: 'charge_adjustment' }] })],
      [entry('invoice', 4100, 0, 'inv-1'), entry('adjustment', -1000, 0, 'inv-1')],
      [note(1000)],
    );
    expect(checks(v)).toEqual(['CREDIT_NOT_REFLECTED']);
    expect(v[0]).toMatchObject({ expected: 1000, actual: 0 });
  });

  it('sums several credit notes applied to one invoice', () => {
    const v = reconcile(
      [account({ balance: 3600 })],
      [invoice({ amountDue: 3600, amountCredited: 500 })],
      [entry('invoice', 4100, 0, 'inv-1'), entry('credit_note', 0, 500, 'cn-1')],
      [
        { tenantId: T, appliedToInvoices: [{ invoiceId: 'inv-1', amount: 200 }] },
        { tenantId: T, appliedToInvoices: [{ invoiceId: 'inv-1', amount: 300 }] },
      ],
    );
    expect(v).toEqual([]);
  });

  it('flags a credit applied to an invoice that does not exist', () => {
    const v = reconcile([], [], [], [{ tenantId: T, appliedToInvoices: [{ invoiceId: 'ghost', amount: 50 }] }]);
    expect(v).toEqual([
      expect.objectContaining({ check: 'CREDIT_NOT_REFLECTED', invoiceId: 'ghost', tenantId: T }),
    ]);
  });

  it('counts only credit notes that have been applied', () => {
    expect(
      countAppliedCreditNotes([note(100), { tenantId: T, appliedToInvoices: [] }, { tenantId: T }]),
    ).toBe(1);
  });
});

// ============================================================================
// CLI surface
// ============================================================================

/**
 * The settled counter has no ledger behind it. Until voids became one
 * transaction, a void restored the money and then lowered the counter in a
 * separate write whose failure was only logged — leaving a family's remaining
 * previous balance understated with every other check still clean.
 */
describe('reconcile — ADJUSTMENTS_VS_CREDITED', () => {
  const credited = (amountCredited: number | undefined, adjustments: InvoiceRow['adjustments']) =>
    reconcile(
      [account({ balance: 3100 })],
      [invoice({ amountCredited, amountDue: 3100, adjustments })],
      [entry('invoice', 4100, 0, 'inv-1'), entry('adjustment', -1000, 0, 'inv-1')],
    );

  it('is clean when the itemised adjustments add up to amountCredited', () => {
    const v = credited(1000, [
      { amount: 600, source: 'charge_adjustment' },
      { amount: 400, source: 'credit_note', refId: 'cn-1' },
    ]);
    expect(checks(v)).not.toContain('ADJUSTMENTS_VS_CREDITED');
  });

  it('names an invoice whose adjustments and amountCredited disagree', () => {
    const v = credited(1000, [{ amount: 600, source: 'charge_adjustment' }]);
    expect(v.filter((x) => x.check === 'ADJUSTMENTS_VS_CREDITED')).toEqual([
      expect.objectContaining({ invoiceId: 'inv-1', expected: 600, actual: 1000 }),
    ]);
  });

  it('names an adjustment with no amountCredited at all', () => {
    const v = credited(undefined, [{ amount: 1000, source: 'refund' }]);
    expect(v.filter((x) => x.check === 'ADJUSTMENTS_VS_CREDITED')).toEqual([
      expect.objectContaining({ expected: 1000, actual: 0 }),
    ]);
  });

  it('skips a row written before adjustments were listed', () => {
    expect(checks(credited(1000, undefined))).not.toContain('ADJUSTMENTS_VS_CREDITED');
  });

  it('tolerates float noise', () => {
    const v = credited(0.3, [{ amount: 0.1, source: 'refund' }, { amount: 0.2, source: 'refund' }]);
    expect(checks(v)).not.toContain('ADJUSTMENTS_VS_CREDITED');
  });
});

describe('reconcile — OPENING_LEGS_VS_COUNTER', () => {
  const pay = (over: Partial<PaymentRow>): PaymentRow => ({
    tenantId: T,
    schoolId: SCHOOL,
    studentId: STUDENT,
    status: 'completed',
    ...over,
  });
  const opening = (amount: number, studentId?: string) => ({ targetType: 'opening_balance', amount, studentId });
  // Arrears 5,000, of which 1,000 has been paid.
  const books = (settled: number | undefined): [AccountRow[], InvoiceRow[], LedgerRow[], CreditNoteRow[]] => [
    [account({ balance: 5000 - (settled ?? 0), openingBalance: 5000, openingBalanceSettled: settled })],
    [],
    [entry('opening_balance', 5000), ...(settled ? [entry('payment', 0, settled, 'pay-1')] : [])],
    [],
  ];

  it('passes when the counter equals what completed payments settled', () => {
    const v = reconcile(...books(1000), [
      pay({ applications: [{ targetType: 'invoice', amount: 2000 }, opening(1000)] }),
    ]);
    expect(v).toEqual([]);
  });

  it('names a void that returned the money but left the counter raised', () => {
    // The payment is cancelled and its ledger reversal posted, but the
    // counter still says 1,000 settled: the family appears to owe 4,000 of
    // arrears when they owe 5,000.
    const v = reconcile(
      [account({ balance: 5000, openingBalance: 5000, openingBalanceSettled: 1000 })],
      [],
      [entry('opening_balance', 5000), entry('payment', 0, 1000, 'pay-1'), entry('adjustment', 0, -1000, 'pay-1')],
      [],
      [pay({ status: 'cancelled', applications: [opening(1000)] })],
    );
    expect(v.find((x) => x.check === 'OPENING_LEGS_VS_COUNTER')).toMatchObject({ expected: 0, actual: 1000 });
  });

  it('names a counter that was never raised', () => {
    const v = reconcile(...books(undefined), [pay({ applications: [opening(1000)] })]);
    expect(checks(v)).toContain('OPENING_LEGS_VS_COUNTER');
  });

  it('credits a leg to the student it names, not the payment', () => {
    const sibling = account({ accountId: 'acc-2', studentId: 'student-2', balance: 0, openingBalance: 700, openingBalanceSettled: 700 });
    const v = reconcile(
      [account({ balance: 0, openingBalance: 500, openingBalanceSettled: 500 }), sibling],
      [],
      [
        entry('opening_balance', 500),
        entry('payment', 0, 500, 'pay-1'),
        { ...entry('opening_balance', 700), studentAccountId: 'acc-2' },
        { ...entry('payment', 0, 700, 'pay-1'), studentAccountId: 'acc-2' },
      ],
      [],
      [pay({ studentId: null, applications: [opening(500, STUDENT), opening(700, 'student-2')] })],
    );
    expect(v).toEqual([]);
  });

  it('is skipped when the payments were not loaded', () => {
    expect(reconcile(...books(1000))).toEqual([]);
  });
});

describe('reconcile — ACCOUNT_SCHOOL_MISMATCH (F-19)', () => {
  const OTHER = 'school-2';
  const at = (schoolId: string, previousSchoolIds: string[] = []) => ({ schoolId, previousSchoolIds });

  it('flags every account of a student billed at two schools', () => {
    const v = reconcile(
      [account(), account({ accountId: 'acc-2', schoolId: OTHER })],
      [],
      [],
    ).filter((x) => x.check === 'ACCOUNT_SCHOOL_MISMATCH');
    expect(v.map((x) => [x.accountId, x.expected, x.actual])).toEqual([
      ['acc-1', 1, 2],
      ['acc-2', 1, 2],
    ]);
    expect(v[0].detail).toContain('2 schools');
  });

  it('with an academics snapshot, flags an account at a school the student does not attend', () => {
    const v = reconcile([account()], [], [], [], undefined, new Map([[STUDENT, at(OTHER)]]));
    expect(checks(v)).toEqual(['ACCOUNT_SCHOOL_MISMATCH']);
    expect(v[0].detail).toContain(OTHER);
  });

  it('passes one account at the student\'s own school, with or without a snapshot', () => {
    expect(reconcile([account()], [], [])).toEqual([]);
    expect(reconcile([account()], [], [], [], undefined, new Map([[STUDENT, at(SCHOOL)]]))).toEqual([]);
    expect(reconcile([account()], [], [], [], undefined, new Map([['someone-else', at(OTHER)]]))).toEqual([]);
  });

  it('a transfer is not a mismatch: accounts at the current school and at a school the student left', () => {
    const accounts = [account(), account({ accountId: 'acc-2', schoolId: OTHER })];
    const snapshot = new Map([[STUDENT, at(OTHER, [SCHOOL])]]);
    expect(reconcile(accounts, [], [], [], undefined, snapshot)).toEqual([]);
    expect(countTransfers(accounts, snapshot)).toBe(1);
  });

  it('a transferred student with an account only at the old school is not a mismatch', () => {
    expect(reconcile([account()], [], [], [], undefined, new Map([[STUDENT, at(OTHER, [SCHOOL])]]))).toEqual([]);
  });

  it('history that does not cover every account school is still a mismatch', () => {
    const accounts = [account(), account({ accountId: 'acc-2', schoolId: OTHER }), account({ accountId: 'acc-3', schoolId: 'school-3' })];
    const snapshot = new Map([[STUDENT, at(OTHER, [SCHOOL])]]);
    const v = reconcile(accounts, [], [], [], undefined, snapshot).filter((x) => x.check === 'ACCOUNT_SCHOOL_MISMATCH');
    expect(v.map((x) => x.accountId)).toEqual(['acc-1', 'acc-2', 'acc-3', 'acc-3']);
    expect(v[0].detail).toContain('enrollment history does not explain it');
    expect(v[3].detail).toContain('never attended');
    expect(countTransfers(accounts, snapshot)).toBe(0);
  });

  it('without a snapshot, two schools are flagged: a transfer cannot be told apart', () => {
    const accounts = [account(), account({ accountId: 'acc-2', schoolId: OTHER })];
    expect(reconcile(accounts, [], []).filter((x) => x.check === 'ACCOUNT_SCHOOL_MISMATCH')).toHaveLength(2);
    expect(countTransfers(accounts)).toBe(0);
  });

  it('two students at different schools are not a mismatch', () => {
    expect(reconcile([account(), account({ accountId: 'acc-2', studentId: 'student-2', schoolId: OTHER })], [], [])).toEqual([]);
  });

  it('reproduces the internal-dev shape: 3 students with accounts at two schools → 6 rows, one per account', () => {
    const accounts = ['s-a', 's-b', 's-c'].flatMap((studentId, i) => [
      account({ accountId: `x-${i}`, studentId }),
      account({ accountId: `y-${i}`, studentId, schoolId: OTHER }),
    ]);
    const v = reconcile(accounts, [], []).filter((x) => x.check === 'ACCOUNT_SCHOOL_MISMATCH');
    expect(new Set(v.map((x) => x.studentId)).size).toBe(3);
    expect(v).toHaveLength(6);
  });
});

describe('parseStudentSchools', () => {
  it('reads an array or a map', () => {
    const x = { schoolId: 'x', previousSchoolIds: [] };
    expect(parseStudentSchools('[{"studentId":"s-1","schoolId":"x"}]')).toEqual(new Map([['s-1', x]]));
    expect(parseStudentSchools('{"s-1":"x"}')).toEqual(new Map([['s-1', x]]));
  });

  it('reads the enrollment history in either form', () => {
    const placed = { schoolId: 'x', previousSchoolIds: ['old'] };
    expect(parseStudentSchools('[{"studentId":"s-1","schoolId":"x","previousSchoolIds":["old"]}]')).toEqual(new Map([['s-1', placed]]));
    expect(parseStudentSchools('{"s-1":{"schoolId":"x","previousSchoolIds":["old"]}}')).toEqual(new Map([['s-1', placed]]));
    expect(() => parseStudentSchools('[{"studentId":"s-1","schoolId":"x","previousSchoolIds":"old"}]')).toThrow(/previousSchoolIds/);
  });

  it('rejects an entry without a string studentId and schoolId', () => {
    expect(() => parseStudentSchools('[{"studentId":"s-1"}]')).toThrow(/studentId and schoolId/);
  });
});

describe('parseArgs', () => {
  const base = ['--table', 'edforge-finance-basic', '--region', 'ap-south-1'];

  it('takes an optional academics snapshot', () => {
    expect(parseArgs([...base, '--tenant', 't-1', '--student-schools', 'snap.json']).studentSchools).toBe('snap.json');
  });

  it('accepts a single tenant', () => {
    expect(parseArgs([...base, '--tenant', 't-1'])).toEqual({
      table: 'edforge-finance-basic',
      region: 'ap-south-1',
      tenant: 't-1',
      allTenants: false,
    });
  });

  it('accepts a deliberate all-tenants scan', () => {
    expect(parseArgs([...base, '--all-tenants'])).toMatchObject({ allTenants: true, tenant: undefined });
  });

  it('refuses to default to scanning the whole pooled table', () => {
    expect(() => parseArgs(base)).toThrow(/--tenant <id>, or --all-tenants/);
  });

  it('refuses both scopes at once', () => {
    expect(() => parseArgs([...base, '--tenant', 't-1', '--all-tenants'])).toThrow(/not both/);
  });

  it('requires table and region', () => {
    expect(() => parseArgs(['--region', 'x', '--tenant', 't'])).toThrow(/--table/);
    expect(() => parseArgs(['--table', 'x', '--tenant', 't'])).toThrow(/--region/);
  });

  it('rejects a flag with no value', () => {
    expect(() => parseArgs([...base, '--tenant'])).toThrow(/Missing value for --tenant/);
    expect(() => parseArgs([...base, '--tenant', '--all-tenants'])).toThrow(/Missing value/);
  });
});

describe('CSV output', () => {
  it('quotes fields containing commas or quotes', () => {
    expect(csvRow(['a', 'b,c', 'say "hi"', undefined, 3])).toBe('a,"b,c","say ""hi""",,3');
  });

  it('reports the delta as actual − expected', () => {
    const line = violationToCsv({
      check: 'LEDGER_VS_BALANCE',
      tenantId: T,
      accountId: ACC,
      expected: 3600,
      actual: 4100,
      detail: 'x',
    });
    expect(line.split(',')[8]).toBe('500');
  });
});

describe('round2', () => {
  it('rounds to paisa without float residue', () => {
    expect(round2(0.1 + 0.2)).toBe(0.3);
    expect(round2(1.005 * 1000) / 1000).toBeCloseTo(1.005, 2);
  });
});

// ============================================================================
// Loading — a reconciliation that reads one page reports clean on a fraction
// ============================================================================


describe('loadRows', () => {
  function fakeDoc(pages: Array<{ Items: Record<string, unknown>[]; LastEvaluatedKey?: Record<string, unknown> }>) {
    const sent: any[] = [];
    let i = 0;
    return {
      sent,
      doc: { send: jest.fn(async (cmd: any) => { sent.push(cmd); return pages[i++]; }) } as any,
    };
  }

  const args = { table: 'tbl', region: 'r', allTenants: false, tenant: 't-1' };

  it('follows LastEvaluatedKey to exhaustion', async () => {
    const { doc, sent } = fakeDoc([
      { Items: [{ entityType: 'BILLING_ACCOUNT', accountId: 'a1' }], LastEvaluatedKey: { k: 1 } },
      { Items: [{ entityType: 'INVOICE', invoiceId: 'i1' }], LastEvaluatedKey: { k: 2 } },
      { Items: [{ entityType: 'LEDGER_ENTRY', referenceId: 'i1' }] },
    ]);
    const rows = await loadRows(doc, args);
    expect(sent).toHaveLength(3);
    expect(sent[1].input.ExclusiveStartKey).toEqual({ k: 1 });
    expect(sent[2].input.ExclusiveStartKey).toEqual({ k: 2 });
    expect(rows.BILLING_ACCOUNT).toHaveLength(1);
    expect(rows.INVOICE).toHaveLength(1);
    expect(rows.LEDGER_ENTRY).toHaveLength(1);
  });

  it('keeps paging through empty pages — DynamoDB applies the filter after Limit', async () => {
    const { doc } = fakeDoc([
      { Items: [], LastEvaluatedKey: { k: 1 } },
      { Items: [], LastEvaluatedKey: { k: 2 } },
      { Items: [{ entityType: 'INVOICE', invoiceId: 'late' }] },
    ]);
    const rows = await loadRows(doc, args);
    expect(rows.INVOICE).toEqual([{ entityType: 'INVOICE', invoiceId: 'late' }]);
  });

  it('queries one tenant partition when scoped', async () => {
    const { doc, sent } = fakeDoc([{ Items: [] }]);
    await loadRows(doc, args);
    expect(sent[0].constructor.name).toBe('QueryCommand');
    expect(sent[0].input.KeyConditionExpression).toBe('tenantId = :tenant');
    expect(sent[0].input.ExpressionAttributeValues[':tenant']).toBe('t-1');
  });

  it('scans only when all tenants were asked for explicitly', async () => {
    const { doc, sent } = fakeDoc([{ Items: [] }]);
    await loadRows(doc, { ...args, tenant: undefined, allTenants: true });
    expect(sent[0].constructor.name).toBe('ScanCommand');
  });

  it('filters on exact entityType, so lookup rows are never mistaken for accounts', async () => {
    const { doc, sent } = fakeDoc([{ Items: [] }]);
    await loadRows(doc, args);
    expect(sent[0].input.FilterExpression).toMatch(/^entityType IN \(/);
    expect(Object.values(sent[0].input.ExpressionAttributeValues)).not.toContain('BILLING_ACCOUNT_LOOKUP');
  });

  it('ignores an unexpected entity type rather than crashing', async () => {
    const { doc } = fakeDoc([{ Items: [{ entityType: 'SOMETHING_ELSE' }, { entityType: 'CREDIT_NOTE' }] }]);
    const rows = await loadRows(doc, args);
    expect(rows.CREDIT_NOTE).toHaveLength(1);
  });
});

describe('FIN-3.18 — PAID_AT_INVALID and SUB_PAISA_STORED', () => {
  const pay = (over: Partial<PaymentRow>): PaymentRow => ({
    tenantId: T, schoolId: SCHOOL, studentId: STUDENT, status: 'completed', paymentId: 'p', receiptNumber: 'RCP-1', ...over,
  });

  it('flags "not-a-date" and a date after today; a timestamp, today and null pass', () => {
    const v = paidAtInvalid([
      pay({ paymentId: 'bad', paidAt: 'not-a-date' }),
      pay({ paymentId: 'future', paidAt: '2099-01-01' }),
      pay({ paymentId: 'ok-day', paidAt: '2026-11-13' }),
      pay({ paymentId: 'ok-ts', paidAt: '2026-11-13T10:00:00.000Z' }),
      pay({ paymentId: 'pending', paidAt: null }),
    ], '2026-11-13');
    expect(v.map((x) => x.check)).toEqual(['PAID_AT_INVALID', 'PAID_AT_INVALID']);
    expect(v[0].detail).toContain('not a date');
    expect(v[1].detail).toContain('after 2026-11-13');
  });

  it('reconcile defaults "today" to the UTC day after the run, so a zone ahead of UTC is never flagged', () => {
    const tomorrowUtc = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const v = reconcile([], [], [], [], [pay({ paidAt: tomorrowUtc })]);
    expect(v.filter((x) => x.check === 'PAID_AT_INVALID')).toEqual([]);
  });

  it('flags stored figures finer than a paisa, and tolerates x*100 float noise', () => {
    expect(isWholePaisa(0.1 + 0.2)).toBe(true);
    expect(isWholePaisa(2.78e-17)).toBe(false);
    const v = subPaisaStored(
      [{ tenantId: T, accountId: ACC, schoolId: SCHOOL, studentId: STUDENT, balance: 2.78e-17 } as AccountRow],
      [{ tenantId: T, invoiceId: 'i', schoolId: SCHOOL, studentId: STUDENT, status: 'issued', grandTotal: 100.3, amountPaid: 0, amountDue: 100.3 }],
      [{ tenantId: T, studentAccountId: ACC, entryType: 'payment', debit: 0, credit: 10.005 }],
      [pay({ amount: 10.005 })],
    );
    expect(v.map((x) => x.detail)).toEqual([
      `account ${ACC}: balance=2.78e-17`,
      'ledger entry of account acc-1: credit=10.005',
      'payment RCP-1: amount=10.005',
    ]);
  });
});

describe('FIN-6.7 — OPENING_REVISION_AS_CREDIT (F-04)', () => {
  const opening = `OPENING#${ACC}`;

  it('flags a downward revision posted as a credit, and nothing else', () => {
    const ledger: LedgerRow[] = [
      entry('opening_balance', 50000, 0, opening),
      { ...entry('adjustment', 0, 45000, opening), entryId: 'rev-old', date: '2026-10-01' },
      entry('adjustment', 1000, 0, opening),
      entry('adjustment', -500, 0, opening),
      entry('adjustment', 0, 300, 'inv-9'),
      entry('payment', 0, 700, 'pay-1'),
    ];
    const v = openingRevisionAsCredit([account()], ledger);
    expect(v).toEqual([
      expect.objectContaining({
        check: 'OPENING_REVISION_AS_CREDIT',
        accountId: ACC,
        schoolId: SCHOOL,
        studentId: STUDENT,
        expected: 0,
        actual: 45000,
      }),
    ]);
    expect(v[0].detail).toContain('rev-old on 2026-10-01');
  });

  it('reconcile reports it; a FIN-6.2 negative-debit revision of the same books is clean', () => {
    const asCredit = reconcile(
      [account({ balance: 5000, openingBalance: 5000 })],
      [],
      [entry('opening_balance', 50000, 0, opening), entry('adjustment', 0, 45000, opening)],
    );
    expect(checks(asCredit)).toEqual(['OPENING_REVISION_AS_CREDIT']);

    const asDebit = reconcile(
      [account({ balance: 5000, openingBalance: 5000 })],
      [],
      [entry('opening_balance', 50000, 0, opening), entry('adjustment', -45000, 0, opening)],
    );
    expect(asDebit).toEqual([]);
  });
});

describe('FIN-6.5 — OPENING_EFFECTIVE_DATE_MISSING', () => {
  const opening = `OPENING#${ACC}`;
  const legacy = (row: LedgerRow): LedgerRow => ({ ...row, effectiveDate: undefined, entryId: 'e-old' });

  it('flags previous-balance entries written without effectiveDate, and nothing else', () => {
    const v = openingEffectiveDateMissing([account()], [
      legacy(entry('opening_balance', 5000, 0, opening)),
      legacy(entry('adjustment', 1000, 0, opening)),
      entry('opening_balance', 5000, 0, opening),
      entry('invoice', 4100, 0, 'inv-1'),
      entry('adjustment', -500, 0, 'inv-1'),
    ]);
    expect(v.map((x) => [x.check, x.accountId, x.schoolId])).toEqual([
      ['OPENING_EFFECTIVE_DATE_MISSING', ACC, SCHOOL],
      ['OPENING_EFFECTIVE_DATE_MISSING', ACC, SCHOOL],
    ]);
    expect(v[0].detail).toContain('opening_balance entry e-old');
  });

  it('reconcile reports a legacy entry and is clean once it carries the date', () => {
    const books = (e: LedgerRow) =>
      reconcile([account({ balance: 5000, openingBalance: 5000 })], [], [e]);
    expect(checks(books(legacy(entry('opening_balance', 5000, 0, opening))))).toEqual(['OPENING_EFFECTIVE_DATE_MISSING']);
    expect(books(entry('opening_balance', 5000, 0, opening))).toEqual([]);
  });
});

