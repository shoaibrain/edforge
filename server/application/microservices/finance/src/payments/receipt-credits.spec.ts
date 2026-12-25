import { creditedAtReceipt } from './receipt-credits';
import { receiptState, receiptStateNote } from './receipt-state';

const invoice = {
  adjustments: [
    { amount: 1000.1, createdAt: '2026-05-01T08:00:00.000Z' },
    { amount: 200.2, createdAt: '2026-05-09T08:00:00.000Z' },
  ],
};

describe('what an issued receipt shows as credited', () => {
  it('counts what came off before it was issued, not after', () => {
    expect(creditedAtReceipt(invoice, { createdAt: '2026-05-02T00:00:00.000Z' })).toBe(1000.1);
    expect(creditedAtReceipt(invoice, { createdAt: '2026-05-10T00:00:00.000Z' })).toBe(1200.3);
    expect(creditedAtReceipt({}, { createdAt: '2026-05-10T00:00:00.000Z' })).toBe(0);
  });

  it('goes by completion for a gateway payment, and by recording for a counter one dated later', () => {
    const times = { createdAt: '2026-04-30T00:00:00.000Z', paidAt: '2026-05-02T00:00:00.000Z' };
    expect(creditedAtReceipt(invoice, { ...times, gatewaySessionId: 's' })).toBe(1000.1);
    expect(creditedAtReceipt(invoice, times)).toBe(0);
  });
});

describe('a cheque not yet cleared', () => {
  const payment = { status: 'completed', updatedAt: '2026-05-02T00:00:00.000Z', clearance: 'pending' };

  it('is said on the receipt until it clears', () => {
    expect(receiptState(payment)).toEqual({ status: 'completed', clearance: 'pending' });
    expect(receiptStateNote(receiptState(payment), String)).toBe('Cheque not cleared yet.');
    expect(receiptState({ ...payment, clearance: 'cleared' })).toEqual({ status: 'completed' });
  });

  it('is said beside a part refund', () => {
    const state = receiptState({
      ...payment,
      status: 'partially_refunded',
      refunds: [{ amount: 5, status: 'completed', createdAt: '2026-05-03T00:00:00.000Z' }],
    });
    expect(receiptStateNote(state, String)).toBe('Partially refunded 5 on 2026-05-03\nCheque not cleared yet.');
  });
});
