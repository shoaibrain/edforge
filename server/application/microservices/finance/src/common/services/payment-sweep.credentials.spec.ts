import { Logger } from '@nestjs/common';
import { PaymentSweepService } from './payment-sweep.service';

/**
 * #1943 — when the sweep cannot load a gateway's credentials it never asked
 * the gateway, so the payment may be paid: it must stay pending, not expire.
 */
const payment = { tenantId: 't1', schoolId: 's1', paymentId: 'p1', entityKey: 'PAYMENT#p1', gateway: 'esewa', amount: 100, version: 1 };

function run(row: Record<string, unknown>, getForJob: jest.Mock) {
  const updateItem = jest.fn();
  const send = jest.fn(async (cmd: unknown) => {
    if ((cmd as any).type === 'ScanCommand') return { Items: [payment] };
    if ((cmd as any).type === 'GetCommand') return { Item: row };
    throw new Error('unexpected');
  });
  const ddb = { getSystemClient: () => ({ send }), getTableName: () => 'tbl', updateItem } as never;
  const registry = { hasAdapter: () => true, getAdapter: () => ({ verifyPayment: jest.fn(async () => ({ success: false })) }) } as never;
  const svc = new PaymentSweepService(ddb, registry, {} as never, { getForJob } as never);
  return { result: svc.sweep(), updateItem };
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('PaymentSweepService and gateway credentials (#1943)', () => {
  const ref = '/edforge/payment-gateways/t1/s1/esewa/v0000000000000001';

  it.each([
    ['a legacy plaintext row', { isEnabled: true, gateway: 'esewa', credentials: { secretKey: 'x' } }, jest.fn()],
    ['a missing SSM parameter', { isEnabled: true, gateway: 'esewa', credentialsRef: ref }, jest.fn(async () => ({}))],
    ['an SSM error', { isEnabled: true, gateway: 'esewa', credentialsRef: ref }, jest.fn(async () => { throw new Error('AccessDenied'); })],
  ])('leaves the payment pending on %s', async (_label, row, getForJob) => {
    const { result, updateItem } = run(row, getForJob as jest.Mock);
    const r = await result;
    expect(r).toMatchObject({ processed: 1, expired: 0, completed: 0 });
    expect(updateItem).not.toHaveBeenCalled();
  });

  it('still expires when the gateway, asked with its credentials, says not paid', async () => {
    const { result, updateItem } = run({ isEnabled: true, gateway: 'esewa', credentialsRef: ref }, jest.fn(async () => ({ secretKey: 'sk' })));
    expect(await result).toMatchObject({ expired: 1 });
    expect(updateItem).toHaveBeenCalled();
  });
});

describe('PaymentSweepService receipt month', () => {
  it('numbers a swept receipt by the stored school zone', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-31T18:45:00Z'), advanceTimers: true });
    const send = jest.fn(async (cmd: unknown) =>
      (cmd as any).type === 'ScanCommand' ? { Items: [payment] } : { Item: { isEnabled: true, gateway: 'esewa', credentialsRef: '/ref' } });
    const ddb = {
      getSystemClient: () => ({ send }), getTableName: () => 'tbl', updateItem: jest.fn(),
      getItem: jest.fn().mockResolvedValue({ timeZone: 'Asia/Kathmandu' }),
    } as never;
    const registry = { hasAdapter: () => true, getAdapter: () => ({ verifyPayment: jest.fn(async () => ({ success: true })) }) } as never;
    const sequence = { nextReceiptNumber: jest.fn().mockResolvedValue('RCP-1') };

    await new PaymentSweepService(ddb, registry, sequence as never, { getForJob: jest.fn(async () => ({ secretKey: 'sk' })) } as never).sweep();
    jest.useRealTimers();

    expect(sequence.nextReceiptNumber).toHaveBeenCalledWith(expect.anything(), 't1', 's1', undefined, '2027-01-01');
  });
});
