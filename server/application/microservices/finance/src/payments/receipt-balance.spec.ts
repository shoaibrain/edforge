import { balanceAfterPayment } from './receipt-balance';

const payment = { tenantId: 't', paymentId: 'p', studentAccountId: 'a' };
const db = (...pages: Array<{ items: Array<{ balance: number }>; lastEvaluatedKey?: string }>) => {
  const query = jest.fn();
  pages.forEach((p) => query.mockResolvedValueOnce(p));
  return { query } as any;
};

describe('balanceAfterPayment', () => {
  it('takes the balance after the last of the payment’s rows, across pages', async () => {
    const cursor = Buffer.from(JSON.stringify({ entityKey: 'x' })).toString('base64');
    const reads = db({ items: [{ balance: 900 }], lastEvaluatedKey: cursor }, { items: [{ balance: 400 }] });
    await expect(balanceAfterPayment(reads, {} as any, payment)).resolves.toBe(400);
    expect(reads.query).toHaveBeenCalledTimes(2);
  });

  it('says nothing for a payment across accounts, one with no rows, or a failed read', async () => {
    await expect(balanceAfterPayment(db(), {} as any, { ...payment, studentAccountId: null })).resolves.toBeUndefined();
    await expect(balanceAfterPayment(db({ items: [] }), {} as any, payment)).resolves.toBeUndefined();
    const failing = { query: jest.fn().mockRejectedValue(new Error('down')) } as any;
    await expect(balanceAfterPayment(failing, {} as any, payment)).resolves.toBeUndefined();
  });
});
