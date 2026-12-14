import { buildPaymentForecast, type ForecastInvoice } from './payment-forecast';

const inv = (invoiceId: string, studentId: string, dueDate: string, o: Partial<ForecastInvoice> = {}): ForecastInvoice =>
  ({ invoiceId, studentId, status: 'paid', grandTotal: 1000, amountDue: 0, dueDate, ...o });
const TODAY = '2026-12-14';
const familyOf = (s: string) => ({ a: 'F1', b: 'F1', c: 'F2', d: 'F3' } as Record<string, string>)[s] ?? s;

describe('buildPaymentForecast (#1510)', () => {
  const history = [
    inv('h1', 'a', '2026-09-10'), inv('h2', 'b', '2026-10-10'), inv('h3', 'a', '2026-11-10'), inv('h4', 'a', '2026-08-10'),
    inv('h5', 'c', '2026-10-10'), inv('h6', 'c', '2026-11-10', { grandTotal: 1000, amountCredited: 200 }),
  ];
  const payments = [
    { invoiceId: 'h1', amount: 1000, day: '2026-09-09' }, { invoiceId: 'h2', amount: 1000, day: '2026-10-12' },
    { invoiceId: 'h3', amount: 1000, day: '2026-11-10' }, { invoiceId: 'h4', amount: 400, day: '2026-08-10' }, { invoiceId: 'h4', amount: 600, day: '2026-08-20' },
    { invoiceId: 'h5', amount: 1000, day: '2026-10-10' }, { invoiceId: 'h6', amount: 800, day: '2026-11-01' },
  ];

  it('weights each family by its share of past invoices paid in full by the due date; late families are at risk', () => {
    const out = buildPaymentForecast({
      today: TODAY, history, payments, familyOf,
      overdue: [inv('o1', 'd', '2026-12-01', { status: 'overdue', amountDue: 500 })],
      upcoming: [
        inv('u1', 'a', '2026-12-20', { status: 'issued', amountDue: 1000 }),
        inv('u2', 'c', '2026-12-20', { status: 'issued', amountDue: 1000 }),
        inv('u3', 'd', '2026-12-20', { status: 'issued', amountDue: 700 }),
        inv('u4', 'e', '2026-12-25', { status: 'issued', amountDue: 400 }),
      ],
    });
    expect(out.items).toEqual([
      { dueDate: '2026-12-20', openAmount: 2700, likelyOnTime: 1500, atRisk: 700, invoiceCount: 3 },
      { dueDate: '2026-12-25', openAmount: 400, likelyOnTime: 266.67, atRisk: 0, invoiceCount: 1 },
    ]);
    expect(out.schoolOnTimeShare).toBe(0.667);
    expect(out.atRiskFamilies).toBe(1);
  });

  it('has no estimate for a family without history when the school has none', () => {
    const out = buildPaymentForecast({
      today: TODAY, history: [], payments: [], familyOf, overdue: [],
      upcoming: [inv('u1', 'a', '2026-12-20', { status: 'issued', amountDue: 1000 })],
    });
    expect(out.items[0]).toMatchObject({ openAmount: 1000, likelyOnTime: 0, atRisk: 0 });
    expect(out.schoolOnTimeShare).toBeNull();
  });
});
