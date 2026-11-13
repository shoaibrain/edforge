/**
 * Finance impact report — one fixture per detector, plus the near-misses each
 * must leave alone. Run via: `npm run test:scripts`
 */

import {
  impactReport,
  summarize,
  refundReopened,
  openingRevisionCredit,
  invalidPaidAt,
  siblingOverProrate,
  cancelledWithPayments,
  multiSchoolStudents,
  subPaisaAmounts,
  unsupportedDiscountRules,
  isWholePaisa,
  parseArgs,
  todayIn,
  candidateToCsv,
  type Rows,
} from './finance-impact-report';

const S1 = 'school-1';
const S2 = 'school-2';

function rows(over: Partial<Rows> = {}): Rows {
  return { accounts: [], invoices: [], ledger: [], payments: [], feeStructures: [], discountRules: [], ...over };
}

const invoice = (over: Record<string, any> = {}) => ({
  invoiceId: 'inv-1',
  invoiceNumber: 'INV-1',
  schoolId: S1,
  studentId: 'stu-1',
  status: 'issued',
  grandTotal: 4000,
  amountPaid: 0,
  amountDue: 4000,
  ...over,
});

const payment = (over: Record<string, any> = {}) => ({
  paymentId: 'pay-1',
  schoolId: S1,
  studentId: 'stu-1',
  invoiceId: 'inv-1',
  status: 'completed',
  amount: 4000,
  paidAt: '2026-11-01T00:00:00.000Z',
  refunds: [],
  ...over,
});

describe('finance impact report', () => {
  describe('F-01 REFUND_REOPENED', () => {
    it('flags a refund whose invoice owes money again', () => {
      const r = rows({
        invoices: [invoice({ status: 'partially_paid', amountPaid: 3000, amountDue: 1000 })],
        payments: [payment({ status: 'partially_refunded', refunds: [{ amount: 1000, status: 'completed' }] })],
      });
      expect(refundReopened(r)).toEqual([
        expect.objectContaining({ finding: 'REFUND_REOPENED', recordId: 'pay-1', amount: 1000, studentId: 'stu-1' }),
      ]);
    });

    it('ignores a pending refund, an invoice that owes nothing, and a cancelled invoice', () => {
      expect(
        refundReopened(
          rows({
            invoices: [
              invoice({ invoiceId: 'a', status: 'partially_paid', amountDue: 1000 }),
              invoice({ invoiceId: 'b', status: 'paid', amountDue: 0 }),
              invoice({ invoiceId: 'c', status: 'cancelled', amountDue: 0 }),
            ],
            payments: [
              payment({ paymentId: 'p1', invoiceId: 'a', refunds: [{ amount: 500, status: 'pending' }] }),
              payment({ paymentId: 'p2', invoiceId: 'b', refunds: [{ amount: 500, status: 'completed' }] }),
              payment({ paymentId: 'p3', invoiceId: 'c', refunds: [{ amount: 500, status: 'completed' }] }),
            ],
          }),
        ),
      ).toEqual([]);
    });
  });

  describe('F-04 OPENING_REVISION_CREDIT', () => {
    it('flags a downward previous-balance revision posted as a credit', () => {
      const r = rows({
        accounts: [{ accountId: 'acc-1', schoolId: S1, studentId: 'stu-1' }],
        ledger: [
          { entryId: 'e1', studentAccountId: 'acc-1', entryType: 'opening_balance', referenceId: 'OPENING#acc-1', debit: 50000, credit: 0 },
          { entryId: 'e2', studentAccountId: 'acc-1', entryType: 'adjustment', referenceId: 'OPENING#acc-1', debit: 0, credit: 45000 },
          { entryId: 'e3', studentAccountId: 'acc-1', entryType: 'adjustment', referenceId: 'OPENING#acc-1', debit: 1000, credit: 0 },
          { entryId: 'e4', studentAccountId: 'acc-1', entryType: 'adjustment', referenceId: 'inv-9', debit: -500, credit: 0 },
        ],
      });
      expect(openingRevisionCredit(r)).toEqual([
        expect.objectContaining({ recordId: 'e2', amount: 45000, schoolId: S1, studentId: 'stu-1' }),
      ]);
    });
  });

  describe('F-06 INVALID_PAID_AT', () => {
    it('flags a non-date and a future date, and leaves today and null alone', () => {
      const r = rows({
        payments: [
          payment({ paymentId: 'bad', paidAt: 'not-a-date' }),
          payment({ paymentId: 'future', paidAt: '2099-01-01' }),
          payment({ paymentId: 'today', paidAt: '2026-11-12T10:00:00.000Z' }),
          payment({ paymentId: 'pending', paidAt: null }),
          payment({ paymentId: 'impossible', paidAt: '2026-13-45' }),
        ],
      });
      expect(invalidPaidAt(r, '2026-11-12').map((c) => c.recordId).sort()).toEqual(['bad', 'future', 'impossible']);
    });
  });

  describe('F-09 SIBLING_OVER_PRORATE', () => {
    const fees = [
      { feeStructureId: 'tuition', proRateOnMidTermEntry: true },
      { feeStructureId: 'admission', proRateOnMidTermEntry: false },
    ];
    const line = (feeStructureId: string, discountReason?: string) => ({
      feeStructureId,
      description: feeStructureId,
      total: 10800,
      discountReason,
    });

    it('flags an enrollment line on a pro-rate fee carrying a sibling discount', () => {
      const r = rows({
        feeStructures: fees,
        invoices: [
          invoice({
            enrollmentId: 'enr-1',
            lineItems: [line('tuition', 'sibling_discount:10% sibling'), line('admission', 'sibling_discount:10% sibling')],
          }),
        ],
      });
      expect(siblingOverProrate(r)).toEqual([expect.objectContaining({ recordId: 'inv-1', amount: 10800 })]);
    });

    it('ignores a line that kept its pro-rate beside the rule (written since FIN-2.4)', () => {
      const r = rows({
        feeStructures: fees,
        invoices: [
          invoice({
            enrollmentId: 'enr-1',
            lineItems: [{ ...line('tuition', 'sibling_discount:10% sibling; Pro-rated for mid-term enrollment'), proRateDiscount: 6000 }],
          }),
        ],
      });
      expect(siblingOverProrate(r)).toEqual([]);
    });

    it('ignores operator invoices, drafts and pro-rate lines without a sibling rule', () => {
      const r = rows({
        feeStructures: fees,
        invoices: [
          invoice({ invoiceId: 'op', lineItems: [line('tuition', 'sibling_discount:x')] }),
          invoice({ invoiceId: 'draft', enrollmentId: 'e', status: 'draft', lineItems: [line('tuition', 'sibling_discount:x')] }),
          invoice({ invoiceId: 'pr', enrollmentId: 'e', lineItems: [line('tuition', 'Pro-rated for mid-term enrollment')] }),
          invoice({ invoiceId: 'combined', enrollmentId: 'e', lineItems: [{ ...line('tuition', 'sibling_discount:x; Pro-rated for mid-term enrollment'), proRateDiscount: 6000 }] }),
        ],
      });
      expect(siblingOverProrate(r)).toEqual([]);
    });
  });

  describe('F-18 CANCELLED_WITH_PAYMENTS', () => {
    it('flags cancelled and written-off invoices that hold payments', () => {
      const r = rows({
        invoices: [
          invoice({ invoiceId: 'c', status: 'cancelled', amountPaid: 400, amountDue: 0 }),
          invoice({ invoiceId: 'w', status: 'written_off', amountPaid: 100, amountDue: 0 }),
          invoice({ invoiceId: 'clean', status: 'cancelled', amountPaid: 0, amountDue: 0 }),
          invoice({ invoiceId: 'live', status: 'partially_paid', amountPaid: 400 }),
        ],
      });
      expect(cancelledWithPayments(r).map((c) => [c.recordId, c.amount])).toEqual([
        ['c', 400],
        ['w', 100],
      ]);
    });
  });

  describe('F-19 MULTI_SCHOOL_STUDENT', () => {
    it('flags a student with accounts at two schools, once', () => {
      const r = rows({
        accounts: [
          { accountId: 'a1', schoolId: S1, studentId: 'stu-1' },
          { accountId: 'a2', schoolId: S2, studentId: 'stu-1' },
          { accountId: 'a3', schoolId: S1, studentId: 'stu-2' },
        ],
      });
      expect(multiSchoolStudents(r)).toEqual([
        expect.objectContaining({ recordId: 'stu-1', detail: `billing accounts at 2 schools: ${S1} ${S2}` }),
      ]);
    });
  });

  describe('F-05 SUB_PAISA_AMOUNT', () => {
    it('isWholePaisa tolerates float noise but not a fraction of a paisa', () => {
      expect(isWholePaisa(0.1 + 0.2)).toBe(true);
      expect(isWholePaisa(100.3)).toBe(true);
      expect(isWholePaisa(10.005)).toBe(false);
      expect(isWholePaisa(2.78e-17)).toBe(false);
      expect(isWholePaisa(undefined)).toBe(true);
    });

    it('names each row and field that holds a sub-paisa figure', () => {
      const r = rows({
        accounts: [{ accountId: 'acc-1', schoolId: S1, studentId: 'stu-1', balance: 2.78e-17, totalPaid: 0.3 }],
        payments: [payment({ amount: 10.005 })],
        invoices: [invoice()],
      });
      expect(subPaisaAmounts(r).map((c) => [c.recordId, c.detail])).toEqual([
        ['acc-1', 'accounts: balance=2.78e-17'],
        ['pay-1', 'payments: amount=10.005'],
      ]);
    });
  });

  it('lists active discount rules of a condition generation never applies (FIN-2.21)', () => {
    const r = rows({
      discountRules: [
        { discountRuleId: 'sib', schoolId: S1, name: 'Sibling', condition: { type: 'sibling' }, isActive: true },
        { discountRuleId: 'staff', schoolId: S1, name: 'Staff child', condition: { type: 'staff_child' }, isActive: true },
        { discountRuleId: 'old', schoolId: S1, name: 'Old scholarship', condition: { type: 'scholarship' }, isActive: false },
      ],
    });
    expect(unsupportedDiscountRules(r)).toEqual([
      expect.objectContaining({ finding: 'UNSUPPORTED_DISCOUNT_RULE', recordId: 'staff', detail: expect.stringContaining('staff_child') }),
    ]);
  });

  it('impactReport runs every detector and summarize counts each finding, zeros included', () => {
    const r = rows({
      invoices: [invoice({ status: 'cancelled', amountPaid: 400, amountDue: 0 })],
      payments: [payment({ paidAt: 'x' })],
    });
    const counts = summarize(impactReport(r, '2026-11-12'));
    expect(counts).toEqual({
      REFUND_REOPENED: 0,
      OPENING_REVISION_CREDIT: 0,
      INVALID_PAID_AT: 1,
      SIBLING_OVER_PRORATE: 0,
      CANCELLED_WITH_PAYMENTS: 1,
      MULTI_SCHOOL_STUDENT: 0,
      SUB_PAISA_AMOUNT: 0,
      UNSUPPORTED_DISCOUNT_RULE: 0,
    });
  });

  it('CSV rows carry the finding reference and an empty disposition column', () => {
    const [c] = cancelledWithPayments(rows({ invoices: [invoice({ status: 'cancelled', amountPaid: 400 })] }));
    expect(candidateToCsv(c)).toBe(
      'CANCELLED_WITH_PAYMENTS,F-18,inv-1,school-1,stu-1,400,INV-1 is cancelled and still holds 400 paid,',
    );
  });

  describe('parseArgs', () => {
    const base = ['--table', 't', '--region', 'r'];
    it('requires one tenant and refuses --all-tenants', () => {
      expect(() => parseArgs(base)).toThrow('--tenant');
      expect(() => parseArgs([...base, '--tenant', 'x', '--all-tenants'])).toThrow('not supported');
    });
    it("defaults today to the school's time zone", () => {
      // 19:00 UTC on 11 Nov is 00:45 on 12 Nov in Kathmandu.
      const now = new Date('2026-11-11T19:00:00Z');
      expect(parseArgs([...base, '--tenant', 'x'], now).today).toBe('2026-11-12');
      expect(parseArgs([...base, '--tenant', 'x', '--time-zone', 'UTC'], now).today).toBe('2026-11-11');
      expect(todayIn('UTC', now)).toBe('2026-11-11');
    });
    it('accepts --today and validates it', () => {
      expect(parseArgs([...base, '--tenant', 'x', '--today', '2026-01-02']).today).toBe('2026-01-02');
      expect(() => parseArgs([...base, '--tenant', 'x', '--today', '2/1/2026'])).toThrow('YYYY-MM-DD');
    });
  });
});
