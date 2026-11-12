/**
 * Online payment must never complete without a gateway's confirmation.
 *
 * With no adapter registered there is nothing that can confirm money moved,
 * so initiating is refused before anything is written and a pending payment
 * cannot be completed through verify.
 */

import { PaymentsService } from './payments.service';
import { FinanceErrors } from '../common/errors/finance-errors';

const ctx = { tenantId: 'tenant-1', userId: 'parent-1', jwtToken: 'jwt', role: 'Parent' } as any;
const SCHOOL = '44444444-4444-4444-8444-444444444444';

function build(hasAdapter: boolean, gatewayEnabled = true) {
  const dynamo = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(),
    putItem: jest.fn(),
    updateItem: jest.fn(),
    transactWrite: jest.fn(),
  };
  const invoices = { getEntity: jest.fn(), get: jest.fn(), applyPayment: jest.fn() };
  const registry = { hasAdapter: jest.fn().mockReturnValue(hasAdapter), getAdapter: jest.fn() };
  const service = new PaymentsService(
    dynamo as any,
    { publishEvent: jest.fn() } as any,
    {} as any,
    invoices as any,
    {} as any,
    registry as any,
    { getEntity: jest.fn().mockResolvedValue({ isEnabled: gatewayEnabled }) } as any,
    {} as any,
    {} as any,
  );
  return { service, dynamo, invoices, registry };
}

describe('online payment with no gateway adapter', () => {
  it('refuses to initiate and writes nothing', async () => {
    const { service, dynamo, invoices } = build(false);

    await expect(
      service.initiatePayment(
        SCHOOL,
        { invoiceId: 'inv-1', amount: 4100, gateway: 'esewa', returnUrl: 'https://x/ok', cancelUrl: 'https://x/no' } as any,
        ctx,
      ),
    ).rejects.toMatchObject({ response: { code: FinanceErrors.GATEWAY_NOT_ENABLED } });

    expect(invoices.getEntity).not.toHaveBeenCalled();
    expect(dynamo.putItem).not.toHaveBeenCalled();
  });

  it('does not complete a pending payment through verify', async () => {
    const { service, dynamo, invoices } = build(false);
    dynamo.getItem
      .mockResolvedValueOnce({ paymentId: 'pay-1', schoolId: SCHOOL, invoiceId: 'inv-1' })
      .mockResolvedValueOnce({
        paymentId: 'pay-1',
        schoolId: SCHOOL,
        invoiceId: 'inv-1',
        gateway: 'esewa',
        amount: 4100,
        status: 'pending',
      });

    await expect(service.verifyPayment('session-1', {}, ctx)).rejects.toMatchObject({
      response: { code: FinanceErrors.GATEWAY_NOT_ENABLED },
    });

    expect(dynamo.updateItem).not.toHaveBeenCalled();
    expect(dynamo.transactWrite).not.toHaveBeenCalled();
    expect(dynamo.putItem).not.toHaveBeenCalled();
    expect(invoices.applyPayment).not.toHaveBeenCalled();
  });
});

describe('online payment through a gateway the school has switched off', () => {
  it('refuses to initiate before anything is written', async () => {
    const { service, dynamo, invoices, registry } = build(true, false);

    await expect(
      service.initiatePayment(
        SCHOOL,
        { invoiceId: 'inv-1', amount: 4100, gateway: 'esewa', returnUrl: 'https://x/ok', cancelUrl: 'https://x/no' } as any,
        ctx,
      ),
    ).rejects.toMatchObject({ response: { code: FinanceErrors.GATEWAY_NOT_ENABLED } });

    expect(invoices.getEntity).not.toHaveBeenCalled();
    expect(dynamo.putItem).not.toHaveBeenCalled();
    expect(registry.getAdapter).not.toHaveBeenCalled();
  });
});
