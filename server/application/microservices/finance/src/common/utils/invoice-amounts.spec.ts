import { invoiceAmountCredited, invoiceAmountDue, paidShareOfLines, settledStatus } from './invoice-amounts';

describe('invoice amounts (FIN-5.4)', () => {
  it('reads a missing amountCredited as 0', () => {
    expect(invoiceAmountCredited({})).toBe(0);
    expect(invoiceAmountCredited({ amountCredited: 1000.005 })).toBe(1000.01);
  });

  it('amountDue = grandTotal − amountPaid − amountCredited, never below 0, in paisa', () => {
    expect(invoiceAmountDue(4000, 1000)).toBe(3000);
    expect(invoiceAmountDue(4000, 1000, 1000)).toBe(2000);
    expect(invoiceAmountDue(4000, 3000, 1000)).toBe(0);
    expect(invoiceAmountDue(4000, 3500, 1000)).toBe(0);
    expect(invoiceAmountDue(0.3, 0.1, 0.2)).toBe(0);
    expect(invoiceAmountDue(100.3, 50.1)).toBe(50.2);
  });

  it('status follows the figures: nothing owed is paid, whether money or credit closed it', () => {
    expect(settledStatus(4000, 0)).toBe('paid');
    expect(settledStatus(0, 0)).toBe('paid');
    expect(settledStatus(1000, 3000)).toBe('partially_paid');
    expect(settledStatus(0, 4000)).toBe('issued');
  });

  it('the paid share of some lines follows their part of the total', () => {
    const invoice = { grandTotal: 4000, amountPaid: 1000 };
    expect(paidShareOfLines(invoice, [{ total: 3000 }])).toBe(750);
    expect(paidShareOfLines(invoice, [{ total: 3000 }, { total: 1000 }])).toBe(1000);
    expect(paidShareOfLines({ grandTotal: 0, amountPaid: 0 }, [{ total: 0 }])).toBe(0);
  });
});
