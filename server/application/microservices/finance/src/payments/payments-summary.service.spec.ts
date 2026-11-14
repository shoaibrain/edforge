/**
 * FIN-8.7 — `PaymentsSummaryService.getSummary`: the payments page tiles come
 * from every payment row, by current status, with partially refunded
 * payments counted at their net.
 */
import { BadRequestException } from '@nestjs/common';
import { PaymentsSummaryService } from './payments-summary.service';

const ctx = { tenantId: 'tenant-x', userId: 'u', jwtToken: 'jwt' } as any;
const SCHOOL = 'school-a';

function payment(over: Record<string, unknown> = {}) {
  return {
    entityType: 'PAYMENT',
    paymentId: 'p',
    amount: 1000,
    status: 'completed',
    paidAt: '2026-11-05T06:00:00Z',
    createdAt: '2026-11-05T06:00:00Z',
    refunds: [],
    ...over,
  };
}

function cursorOf(n: number): string {
  return Buffer.from(JSON.stringify({ n })).toString('base64');
}

describe('PaymentsSummaryService.getSummary', () => {
  let ddb: { getClient: jest.Mock; queryGSI: jest.Mock };
  let identity: { getTenantTimezone: jest.Mock };
  let service: PaymentsSummaryService;

  beforeEach(() => {
    ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    };
    identity = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
    service = new PaymentsSummaryService(ddb as any, identity as any);
  });

  it('buckets by current status and counts partially refunded payments at their net', async () => {
    ddb.queryGSI.mockResolvedValueOnce({
      items: [
        payment({ paymentId: 'c1', amount: 4100 }),
        payment({ paymentId: 'c2', amount: 1000.5 }),
        payment({
          paymentId: 'pr',
          status: 'partially_refunded',
          amount: 5000,
          refunds: [
            { amount: 1200, status: 'completed' },
            { amount: 300, status: 'failed' },
          ],
        }),
        payment({ paymentId: 'rf', status: 'refunded', amount: 700, refunds: [{ amount: 700, status: 'completed' }] }),
        payment({ paymentId: 'vd', status: 'cancelled', amount: 2500 }),
        payment({ paymentId: 'gw', status: 'cancelled', amount: 999, paidAt: null }),
        payment({ paymentId: 'fl', status: 'failed', amount: 50, paidAt: null }),
        payment({ paymentId: 'pd', status: 'pending', amount: 60, paidAt: null }),
        payment({ paymentId: 'pc', status: 'processing', amount: 40, paidAt: null }),
      ],
      hasMore: false,
    });

    const res = await service.getSummary(SCHOOL, ctx);

    expect(res).toMatchObject({
      schoolId: SCHOOL,
      completed: { count: 2, amount: 5100.5 },
      partiallyRefunded: { count: 1, amount: 5000, refundedAmount: 1200, netAmount: 3800 },
      refunded: { count: 1, amount: 700 },
      voided: { count: 1, amount: 2500 },
      pending: { count: 2, amount: 100 },
      failed: { count: 2, amount: 1049 },
      netCollected: 8900.5,
      totalRefunded: 1900,
      totalCount: 9,
    });
    expect(res).not.toHaveProperty('from');
  });

  it('reads every page, with no item ceiling', async () => {
    const pages = 30;
    for (let i = 0; i < pages; i++) {
      ddb.queryGSI.mockResolvedValueOnce({
        items: Array.from({ length: 500 }, (_, j) => payment({ paymentId: `p${i}-${j}`, amount: 1 })),
        lastEvaluatedKey: i < pages - 1 ? cursorOf(i) : undefined,
        hasMore: i < pages - 1,
      });
    }

    const res = await service.getSummary(SCHOOL, ctx);

    expect(ddb.queryGSI).toHaveBeenCalledTimes(pages);
    expect(res.completed).toEqual({ count: 15_000, amount: 15_000 });
    expect(ddb.queryGSI.mock.calls[1][10]).toEqual({ n: 0 });
  });

  it('queries only PAYMENT rows of the school partition', async () => {
    await service.getSummary(SCHOOL, ctx);
    const [, index, pk, sk, op, filter, values] = ddb.queryGSI.mock.calls[0];
    expect([index, pk, sk, op]).toEqual(['GSI1', `TENANT#tenant-x#SCHOOL#${SCHOOL}`, 'PAYMENT#', 'begins_with']);
    expect(filter).toBe('entityType = :entityType');
    expect(values).toEqual({ ':entityType': 'PAYMENT' });
  });

  it('selects by the school day of payment, inclusive at both ends', async () => {
    ddb.queryGSI.mockResolvedValueOnce({
      items: [
        // 18:20Z on 31 Oct is 00:05 on 1 Nov in Kathmandu: inside.
        payment({ paymentId: 'a', amount: 1, paidAt: '2026-10-31T18:20:00Z' }),
        // 18:10Z on 31 Oct is 23:55 on 31 Oct in Kathmandu: outside.
        payment({ paymentId: 'b', amount: 2, paidAt: '2026-10-31T18:10:00Z' }),
        payment({ paymentId: 'c', amount: 4, paidAt: '2026-11-30T12:00:00Z' }),
        // 18:20Z on 30 Nov is 1 Dec in Kathmandu: outside.
        payment({ paymentId: 'd', amount: 8, paidAt: '2026-11-30T18:20:00Z' }),
        // Never paid: dated by createdAt.
        payment({ paymentId: 'e', status: 'pending', amount: 16, paidAt: null, createdAt: '2026-11-10T00:00:00Z' }),
      ],
      hasMore: false,
    });

    const res = await service.getSummary(SCHOOL, ctx, { from: '2026-11-01', to: '2026-11-30' });

    expect(res.completed).toEqual({ count: 2, amount: 5 });
    expect(res.pending).toEqual({ count: 1, amount: 16 });
    expect(res).toMatchObject({ from: '2026-11-01', to: '2026-11-30' });
  });

  it('falls back to the UTC day when the timezone is unknown', async () => {
    identity.getTenantTimezone.mockResolvedValue(null);
    ddb.queryGSI.mockResolvedValueOnce({
      items: [payment({ amount: 1, paidAt: '2026-10-31T18:20:00Z' })],
      hasMore: false,
    });

    const res = await service.getSummary(SCHOOL, ctx, { from: '2026-11-01' });

    expect(res.completed.count).toBe(0);
  });

  it.each([
    [{ from: '2026-11-1' }],
    [{ to: 'yesterday' }],
    [{ from: '2026-11-30', to: '2026-11-01' }],
  ])('refuses a malformed or inverted range %j', async (range) => {
    await expect(service.getSummary(SCHOOL, ctx, range)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.getSummary(SCHOOL, ctx, range)).rejects.toMatchObject({
      response: { code: 'PAYMENTS_SUMMARY_INVALID_PERIOD' },
    });
    expect(ddb.queryGSI).not.toHaveBeenCalled();
  });

  it('sums in paisa', async () => {
    ddb.queryGSI.mockResolvedValueOnce({
      items: [payment({ amount: 0.1 }), payment({ amount: 0.2 })],
      hasMore: false,
    });
    const res = await service.getSummary(SCHOOL, ctx);
    expect(res.completed.amount).toBe(0.3);
    expect(res.netCollected).toBe(0.3);
  });
});
