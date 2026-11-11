import { refundWouldStrandMoney } from './payment-shape';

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
