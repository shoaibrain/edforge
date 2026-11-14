/**
 * FIN-9.8 (F-02, latent) — online payments stay off until the gateway epic.
 *
 * The real registry registers no adapter, so initiatePayment refuses with
 * GATEWAY_NOT_ENABLED before reading or writing anything, even when the school
 * has the gateway switched on. The sweep's schedule is pinned DISABLED in
 * server/lib/tenant-template/online-payments-off.spec.ts. Enabling a gateway
 * means changing this spec on purpose.
 */
import { Logger } from '@nestjs/common';
import { GatewayAdapterRegistryService } from './gateway-adapter-registry.service';
import { PaymentsService } from '../../payments/payments.service';
import { FinanceErrors } from '../../common/errors/finance-errors';

const ctx = { tenantId: 'tenant-1', userId: 'parent-1', jwtToken: 'jwt', role: 'Parent' } as any;
const SCHOOL = '44444444-4444-4444-8444-444444444444';
const adapter = (gatewayName: string) => ({ gatewayName, initiatePayment: jest.fn(), verifyPayment: jest.fn() }) as any;

describe('online payments stay off (FIN-9.8)', () => {
  beforeEach(() => jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  const registry = () => new GatewayAdapterRegistryService(adapter('esewa'), adapter('khalti'));

  it('the registry registers no adapter, though both are constructed', () => {
    const r = registry();
    expect(r.hasAdapter('esewa')).toBe(false);
    expect(r.hasAdapter('khalti')).toBe(false);
    expect(() => r.getAdapter('esewa')).toThrow(/No adapter registered/);
  });

  it.each(['esewa', 'khalti'])('initiatePayment through %s returns GATEWAY_NOT_ENABLED and touches nothing, even with the school gateway on', async (gateway) => {
    const dynamo = { getClient: jest.fn(), getItem: jest.fn(), putItem: jest.fn(), updateItem: jest.fn(), transactWrite: jest.fn() };
    const invoices = { getEntity: jest.fn() };
    const gatewayConfig = { getEntity: jest.fn().mockResolvedValue({ isEnabled: true }) };
    const service = new PaymentsService(
      dynamo as any, { publishEvent: jest.fn() } as any, {} as any, invoices as any, {} as any,
      registry(), gatewayConfig as any, {} as any, {} as any,
    );
    await expect(
      service.initiatePayment(SCHOOL, { invoiceId: 'inv-1', amount: 4100, gateway, returnUrl: 'https://x/ok', cancelUrl: 'https://x/no' } as any, ctx),
    ).rejects.toMatchObject({ response: { code: FinanceErrors.GATEWAY_NOT_ENABLED } });
    expect(gatewayConfig.getEntity).not.toHaveBeenCalled();
    expect(invoices.getEntity).not.toHaveBeenCalled();
    for (const m of Object.values(dynamo)) expect(m).not.toHaveBeenCalled();
  });
});
