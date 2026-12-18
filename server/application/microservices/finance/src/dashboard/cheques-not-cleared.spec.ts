import { chequesNotCleared } from './dashboard.service';
import { dashboardSummarySchema } from '@aibrains/shared-types';

const pay = (clearance: string | undefined, amount: number, refunded = 0) =>
  ({
    gateway: 'cheque',
    clearance,
    amount,
    status: 'completed',
    refunds: refunded ? [{ amount: refunded, status: 'completed' }] : [],
  }) as any;

describe('chequesNotCleared (#1505)', () => {
  it('counts only pending cheques, net of refunds, and not cleared or untracked ones', () => {
    expect(
      chequesNotCleared([pay('pending', 4100), pay('pending', 1000, 250), pay('cleared', 9000), pay(undefined, 700)]),
    ).toEqual({ count: 2, amount: 4850 });
  });

  it('is zero once the last one clears', () => {
    expect(chequesNotCleared([pay('cleared', 100)])).toEqual({ count: 0, amount: 0 });
  });

  it('is an optional, additive field on the summary contract', () => {
    const shape = dashboardSummarySchema.shape.chequesNotCleared;
    expect(shape.safeParse({ count: 1, amount: 10 }).success).toBe(true);
    expect(shape.safeParse(undefined).success).toBe(true);
  });
});
