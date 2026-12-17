import { Logger } from '@nestjs/common';
import { OverdueDetectionService } from './overdue-detection.service';
import { PaymentSweepService } from './payment-sweep.service';
import { RecurringBillingService } from './recurring-billing.service';
import { UnbilledAccountsCheckService } from './unbilled-accounts-check.service';

/**
 * FIN-9.5 (F-16) — each scheduled job that catches its own failure says so
 * with `error` on its result (scheduled.ts turns that into ran: false and a
 * metric). A run that succeeds returns exactly what it returned before.
 */
function ddb(send: jest.Mock) {
  return { getSystemClient: () => ({ send }), getTableName: () => 'edforge-finance-test', getItem: jest.fn().mockResolvedValue(undefined) } as never;
}
const throttled = () => jest.fn().mockRejectedValue(Object.assign(new Error('Rate exceeded'), { name: 'ProvisionedThroughputExceededException' }));
const empty = () => jest.fn().mockResolvedValue({ Items: [] });

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('OverdueDetectionService.runOnce', () => {
  const svc = (send: jest.Mock) => new OverdueDetectionService(ddb(send), { publishInvoiceStatusChanged: jest.fn() } as never);

  it('reports a failed scan', async () => {
    expect(await svc(throttled()).runOnce()).toEqual({ marked: 0, scanned: 0, error: 'Rate exceeded' });
  });
  it('a clean run is unchanged', async () => {
    expect(await svc(empty()).runOnce()).toEqual({ marked: 0, scanned: 0 });
  });
});

describe('PaymentSweepService.runOnce', () => {
  const svc = (send: jest.Mock) => new PaymentSweepService(ddb(send), {} as never, {} as never, {} as never);

  it('reports a failed scan', async () => {
    expect(await svc(throttled()).runOnce()).toEqual({ processed: 0, expired: 0, completed: 0, error: 'Rate exceeded' });
  });
  it('a clean run is unchanged', async () => {
    expect(await svc(empty()).runOnce()).toEqual({ processed: 0, expired: 0, completed: 0 });
  });
});

describe('UnbilledAccountsCheckService.runOnce', () => {
  const svc = (send: jest.Mock) => new UnbilledAccountsCheckService(ddb(send));

  it('reports a failed scan', async () => {
    expect(await svc(throttled()).runOnce()).toEqual({ scanned: 0, unbilled: 0, error: 'Rate exceeded' });
  });
  it('a clean run is unchanged', async () => {
    expect(await svc(empty()).runOnce()).toEqual({ scanned: 0, unbilled: 0 });
  });
});

describe('RecurringBillingService.runOnce', () => {
  const svc = (send: jest.Mock) => new RecurringBillingService(ddb(send), {} as never);

  it('reports a failed scan', async () => {
    expect(await svc(throttled()).runOnce()).toEqual({ scanned: 0, pending: 0, error: 'Rate exceeded' });
  });
  it('a clean run is unchanged', async () => {
    expect(await svc(empty()).runOnce()).toEqual({ scanned: 0, pending: 0 });
  });
});
