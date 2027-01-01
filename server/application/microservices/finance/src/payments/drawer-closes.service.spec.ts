import { DrawerClosesService, expectedCashOf } from './drawer-closes.service';

const ctx = { tenantId: 't', userId: 'cashier-1', role: 'Accountant', jwtToken: 'j' } as any;
const pay = (o: Record<string, unknown>) => ({
  gateway: 'cash', status: 'completed', amount: 1000, createdBy: 'cashier-1', paidAt: '2026-12-14T05:00:00Z', createdAt: '2026-12-14T05:00:00Z', ...o,
}) as any;

describe('expectedCashOf', () => {
  it('counts only this cashier\'s cash, net of completed refunds', () => {
    const out = expectedCashOf([
      pay({}), pay({ amount: 500, status: 'partially_refunded', refunds: [{ status: 'completed', amount: 200 }, { status: 'pending', amount: 100 }] }),
      pay({ gateway: 'cheque' }), pay({ createdBy: 'other' }), pay({ status: 'cancelled' }),
    ], 'cashier-1');
    expect(out).toEqual({ amount: 1300, count: 2 });
  });

  it('excludes refunds completed on a different school day (including across timezone midnight)', () => {
    const out = expectedCashOf([
      pay({
        amount: 1000,
        status: 'partially_refunded',
        refunds: [
          // Same day in Asia/Kathmandu (13:45 on 2026-12-14)
          { status: 'completed', amount: 200, refundedAt: '2026-12-14T08:00:00Z' },
          // Next school day in Asia/Kathmandu (00:45 on 2026-12-15, even though UTC is still Dec 14)
          { status: 'completed', amount: 300, refundedAt: '2026-12-14T19:00:00Z' },
          // Later day entirely
          { status: 'completed', amount: 100, refundedAt: '2026-12-16T05:00:00Z' },
        ],
      }),
    ], 'cashier-1', '2026-12-14', 'Asia/Kathmandu');
    expect(out).toEqual({ amount: 800, count: 1 });
  });
});

describe('DrawerClosesService (#1504)', () => {
  function build(payments: any[], today = '2026-12-14') {
    const put = jest.fn().mockResolvedValue(undefined);
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      queryGSI: jest.fn(async (...args: any[]) => {
        const range = args[11] as { lower: string };
        return { items: range.lower.startsWith('PAYMENT#completed#') ? payments : [] };
      }),
      putItem: put,
      query: jest.fn().mockResolvedValue({ items: [] }),
    };
    const identity: any = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
    const service = new DrawerClosesService(ddb, identity);
    jest.useFakeTimers().setSystemTime(new Date(`${today}T10:00:00Z`));
    return { service, put, ddb };
  }
  afterEach(() => jest.useRealTimers());

  it('records expected, counted and the difference for the school day', async () => {
    const { service, put } = build([pay({}), pay({ amount: 500 }), pay({ createdBy: 'other' }), pay({ paidAt: '2026-12-12T05:00:00Z' })]);
    const out = await service.close('s', { day: '2026-12-14', countedCash: 1400, note: 'short 100' }, ctx);
    expect(out).toMatchObject({ day: '2026-12-14', cashierId: 'cashier-1', expectedCash: 1500, countedCash: 1400, difference: -100, paymentCount: 2, note: 'short 100' });
    expect(put).toHaveBeenCalledWith({}, expect.objectContaining({ entityKey: 'DRAWER_CLOSE#s#2026-12-14#cashier-1' }), 'attribute_not_exists(entityKey)');
  });

  it('refuses a second close and a future day', async () => {
    const { service, put } = build([]);
    put.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' }));
    await expect(service.close('s', { day: '2026-12-14', countedCash: 0 }, ctx)).rejects.toMatchObject({ response: { code: 'DRAWER_ALREADY_CLOSED' } });
    await expect(service.close('s', { day: '2026-12-20', countedCash: 0 }, ctx)).rejects.toMatchObject({ response: { code: 'DRAWER_DAY_IN_FUTURE' } });
  });
});
