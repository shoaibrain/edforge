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
      truncated: false,
    });
    expect(res).not.toHaveProperty('from');
  });

  it('reads every page of an unbounded summary within the budget', async () => {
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
    expect(res.truncated).toBe(false);
    expect(ddb.queryGSI.mock.calls[1][10]).toEqual({ n: 0 });
  });

  it('stops at the page budget and says the totals are partial', async () => {
    service.limits = { ...service.limits, maxPages: 3 };
    ddb.queryGSI.mockResolvedValue({ items: [payment({ amount: 1 })], lastEvaluatedKey: cursorOf(1), hasMore: true });

    const res = await service.getSummary(SCHOOL, ctx);

    expect(ddb.queryGSI).toHaveBeenCalledTimes(3);
    expect(res.truncated).toBe(true);
    expect(res.completed.count).toBe(3);
  });

  it('stops at the time budget', async () => {
    service.limits = { ...service.limits, timeBudgetMs: 0 };

    const res = await service.getSummary(SCHOOL, ctx, { from: '2026-11-01', to: '2026-11-30' });

    expect(ddb.queryGSI).not.toHaveBeenCalled();
    expect(res.truncated).toBe(true);
  });

  it('an unbounded summary reads the whole PAYMENT prefix of the school partition, projected', async () => {
    await service.getSummary(SCHOOL, ctx);
    expect(ddb.queryGSI).toHaveBeenCalledTimes(1);
    const [, index, pk, sk, , filter, values, names, limit, forward, , between, projection] = ddb.queryGSI.mock.calls[0];
    expect([index, pk, sk]).toEqual(['GSI1', `TENANT#tenant-x#SCHOOL#${SCHOOL}`, undefined]);
    expect(between).toEqual({ lower: 'PAYMENT#', upper: 'PAYMENT#~' });
    expect(filter).toBe('#entityType = :entityType');
    expect(values).toEqual({ ':entityType': 'PAYMENT' });
    expect([limit, forward]).toEqual([500, true]);
    expect(projection).toBe('#entityType, #status, #amount, #paidAt, #createdAt, #refunds');
    expect(names).toMatchObject({ '#status': 'status', '#refunds': 'refunds' });
  });

  it('a ranged summary reads each status slice, a day wider each side, and voids with no upper bound', async () => {
    await service.getSummary(SCHOOL, ctx, { from: '2026-11-01', to: '2026-11-30' });

    const between = ddb.queryGSI.mock.calls.map((c) => c[11]);
    expect(between).toEqual([
      { lower: 'PAYMENT#completed#2026-10-31', upper: 'PAYMENT#completed#2026-12-01~' },
      { lower: 'PAYMENT#pending#2026-10-31', upper: 'PAYMENT#pending#2026-12-01~' },
      { lower: 'PAYMENT#processing#2026-10-31', upper: 'PAYMENT#processing#2026-12-01~' },
      { lower: 'PAYMENT#failed#2026-10-31', upper: 'PAYMENT#failed#2026-12-01~' },
      { lower: 'PAYMENT#refunded#2026-10-31', upper: 'PAYMENT#refunded#2026-12-01~' },
      { lower: 'PAYMENT#partially_refunded#2026-10-31', upper: 'PAYMENT#partially_refunded#2026-12-01~' },
      { lower: 'PAYMENT#cancelled#2026-10-31', upper: 'PAYMENT#cancelled#~' },
    ]);
  });

  it('a one-sided range leaves the other side open', async () => {
    await service.getSummary(SCHOOL, ctx, { to: '2026-11-30' });
    expect(ddb.queryGSI.mock.calls[0][11]).toEqual({ lower: 'PAYMENT#completed#', upper: 'PAYMENT#completed#2026-12-01~' });

    ddb.queryGSI.mockClear();
    await service.getSummary(SCHOOL, ctx, { from: '2026-11-01' });
    expect(ddb.queryGSI.mock.calls[0][11]).toEqual({ lower: 'PAYMENT#completed#2026-10-31', upper: 'PAYMENT#completed#~' });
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

  describe('a payment with an invalid paidAt', () => {
    const rows = () => [
      payment({ paymentId: 'ok', amount: 100 }),
      payment({ paymentId: 'bad-paid', amount: 200, paidAt: 'not-a-date' }),
      payment({ paymentId: 'bad-both', amount: 400, paidAt: 'not-a-date', createdAt: 'also-bad' }),
    ];

    it('is still counted when no range is given', async () => {
      ddb.queryGSI.mockResolvedValueOnce({ items: rows(), hasMore: false });
      const res = await service.getSummary(SCHOOL, ctx);
      expect(res.completed).toEqual({ count: 3, amount: 700 });
    });

    it('falls back to createdAt in a range, and is skipped when neither date is valid', async () => {
      ddb.queryGSI.mockResolvedValue({ items: [], hasMore: false });
      ddb.queryGSI.mockResolvedValueOnce({ items: rows(), hasMore: false });
      const res = await service.getSummary(SCHOOL, ctx, { from: '2026-11-01', to: '2026-11-30' });
      expect(res.completed).toEqual({ count: 2, amount: 300 });
    });
  });
});
