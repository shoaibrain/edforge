import { lastYearSameDate, type LastYearSameDateInput } from './last-year-same-date';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import type { PaymentEntity } from '../common/entities/payment.entity';

const YEARS = [
  { yearId: 'y82', name: '2082-83', startDate: '2025-04-14', endDate: '2026-04-13' },
  { yearId: 'y83', name: '2083-84', startDate: '2026-04-14', endDate: '2027-04-13' },
];

const inv = (over: Partial<InvoiceEntity>): InvoiceEntity =>
  ({ invoiceId: 'i', academicYear: '2082-83', status: 'issued', grandTotal: 1000, amountPaid: 0, amountDue: 1000, issuedDate: '2025-05-01', ...over }) as InvoiceEntity;

const pay = (over: Partial<PaymentEntity>): PaymentEntity =>
  ({ paymentId: 'p', status: 'completed', amount: 400, invoiceId: 'i', paidAt: '2025-06-01T05:00:00Z', createdAt: '2025-06-01T05:00:00Z', refunds: [], ...over }) as PaymentEntity;

const run = (over: Partial<LastYearSameDateInput>) =>
  lastYearSameDate({
    years: YEARS,
    today: '2026-12-17',
    invoices: [],
    payments: [],
    dayOf: (v) => v?.slice(0, 10),
    ...over,
  });

describe('lastYearSameDate (#1501)', () => {
  it('compares to the same number of days into last year, counting bills issued and money paid by then', () => {
    // 2026-12-17 is 247 days after 2026-04-14; 247 days after 2025-04-14 is 2025-12-17.
    const res = run({
      invoices: [
        inv({ invoiceId: 'a', grandTotal: 1000 }),
        inv({ invoiceId: 'b', grandTotal: 600, amountCredited: 100, issuedDate: '2025-12-17' }),
        inv({ invoiceId: 'late', grandTotal: 5000, issuedDate: '2025-12-18' }),
        inv({ invoiceId: 'this-year', academicYear: '2083-84', grandTotal: 9000, issuedDate: '2025-06-01' }),
        inv({ invoiceId: 'draft', status: 'draft', grandTotal: 9000 }),
        inv({ invoiceId: 'gone', status: 'cancelled', grandTotal: 9000 }),
      ],
      payments: [
        pay({ invoiceId: 'a', amount: 400 }),
        pay({ invoiceId: 'b', amount: 200, paidAt: '2025-12-17T10:00:00Z' }),
        pay({ invoiceId: 'a', amount: 300, paidAt: '2025-12-18T01:00:00Z' }),
        pay({ invoiceId: 'late', amount: 5000 }),
        pay({ invoiceId: 'a', amount: 100, status: 'failed' }),
      ],
    });
    expect(res).toEqual({ paidShare: 0.4, asOf: '2025-12-17', academicYear: '2082-83' });
  });

  it('counts a payment refunded after the day in full, and one refunded by then net of it', () => {
    const res = run({
      invoices: [inv({ invoiceId: 'a', grandTotal: 1000 })],
      payments: [
        pay({ invoiceId: 'a', amount: 500, status: 'refunded', refunds: [{ id: 'r1', paymentId: 'p', amount: 500, reason: 'x', status: 'completed', refundedAt: '2026-01-05T00:00:00Z', createdAt: '2026-01-05T00:00:00Z' }] }),
        pay({ invoiceId: 'a', amount: 300, status: 'partially_refunded', refunds: [{ id: 'r2', paymentId: 'p', amount: 100, reason: 'x', status: 'completed', refundedAt: '2025-07-01T00:00:00Z', createdAt: '2025-07-01T00:00:00Z' }] }),
      ],
    });
    expect(res?.paidShare).toBe(0.7);
  });

  it('takes only the legs of a family payment that went to last year’s bills', () => {
    const res = run({
      invoices: [inv({ invoiceId: 'a', grandTotal: 1000 }), inv({ invoiceId: 'new', academicYear: '2083-84' })],
      payments: [
        pay({
          invoiceId: null,
          amount: 700,
          applications: [
            { targetType: 'invoice', invoiceId: 'a', amount: 250 },
            { targetType: 'invoice', invoiceId: 'new', amount: 450 },
          ],
        }),
      ],
    });
    expect(res?.paidShare).toBe(0.25);
  });

  it('for a year that is over, compares whole year with whole year', () => {
    const years = [
      { yearId: 'y81', name: '2081-82', startDate: '2024-04-13', endDate: '2025-04-13' },
      ...YEARS,
    ];
    const res = run({
      years,
      academicYearId: 'y82',
      invoices: [inv({ academicYear: '2081-82', issuedDate: '2025-04-13' })],
      payments: [pay({ amount: 1000, paidAt: '2025-04-13T00:00:00Z' })],
    });
    expect(res).toEqual({ paidShare: 1, asOf: '2025-04-13', academicYear: '2081-82' });
  });

  it('is left out with no previous year, a year not yet started, or nothing billed by then', () => {
    expect(run({ years: [YEARS[1]], invoices: [inv({})] })).toBeNull();
    expect(run({ academicYearId: 'y83', today: '2026-04-01', invoices: [inv({})] })).toBeNull();
    expect(run({ invoices: [inv({ issuedDate: '2026-01-01' })] })).toBeNull();
    expect(run({ academicYearId: 'missing', invoices: [inv({})] })).toBeNull();
    expect(run({ years: YEARS.map((y) => ({ ...y, endDate: undefined })), invoices: [inv({})] })).toBeNull();
  });
});
