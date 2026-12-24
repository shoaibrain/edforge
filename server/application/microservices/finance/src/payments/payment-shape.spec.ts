import { refundWouldStrandMoney, refundedFromInvoice } from './payment-shape';

const invoice = (id: string) => ({ targetType: 'invoice' as const, invoiceId: id, amount: 100 });
const opening = { targetType: 'opening_balance' as const, amount: 100, studentId: 'stu-1' };

describe('refundWouldStrandMoney', () => {
  it.each([
    ['a payment recorded before applications existed', { invoiceId: 'inv-1' }, false],
    ['a single-invoice payment', { invoiceId: 'inv-1', applications: [invoice('inv-1')] }, false],
    ['a single-invoice payment that also settled a previous balance', { invoiceId: 'inv-1', applications: [invoice('inv-1'), opening] }, false],
    ['a family payment across invoices', { invoiceId: null, applications: [invoice('a'), invoice('b')] }, false],
    ['a previous-balance-only payment', { invoiceId: null, applications: [opening] }, true],
    ['a family payment that also settled a previous balance', { invoiceId: null, applications: [invoice('a'), invoice('b'), opening] }, true],
    ['a payment that records nothing it was applied to', { invoiceId: null }, true],
  ])('%s → %s', (_name, payment, expected) => {
    expect(refundWouldStrandMoney(payment as any)).toBe(expected);
  });
});

describe('refundedFromInvoice', () => {
  const refund = (status: 'pending' | 'completed' | 'failed', amount: number, legs?: Array<{ invoiceId: string; amount: number }>) =>
    ({ id: `r-${status}-${amount}`, paymentId: 'pay-1', amount, reason: 'x', status, refundedAt: null, createdAt: '2026-12-01T00:00:00Z', ...(legs ? { legs } : {}) });
  const split = { invoiceId: null, applications: [{ targetType: 'invoice' as const, invoiceId: 'a', amount: 300 }, { targetType: 'invoice' as const, invoiceId: 'b', amount: 200 }] };

  it('counts only refunds that completed, with or without named bills', () => {
    const payment = {
      ...split,
      refunds: [
        refund('completed', 50, [{ invoiceId: 'a', amount: 50 }]),
        refund('pending', 100, [{ invoiceId: 'a', amount: 100 }]),
        refund('failed', 120, [{ invoiceId: 'a', amount: 120 }]),
      ],
    };
    expect(refundedFromInvoice(payment as any, 'a')).toBe(50);
    expect(refundedFromInvoice(payment as any, 'b')).toBe(0);
  });

  it('a single-bill payment ignores a refund that is still pending or failed', () => {
    const payment = { invoiceId: 'a', applications: [{ targetType: 'invoice' as const, invoiceId: 'a', amount: 500 }], refunds: [refund('pending', 200), refund('failed', 100), refund('completed', 25)] };
    expect(refundedFromInvoice(payment as any, 'a')).toBe(25);
  });
});
