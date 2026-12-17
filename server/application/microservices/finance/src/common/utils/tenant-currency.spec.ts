import { resolveTenantCurrency } from './tenant-currency';

const ctx = { tenantId: 't1', userId: 'u1' } as any;
const identity = (c: string | null) => ({ getTenantCurrency: jest.fn().mockResolvedValue(c) });

describe('resolveTenantCurrency', () => {
  it("returns the school's currency, whatever it is", async () => {
    await expect(resolveTenantCurrency(identity('USD'), undefined, ctx)).resolves.toBe('USD');
    await expect(resolveTenantCurrency(identity('GBP'), 'GBP', ctx)).resolves.toBe('GBP');
  });

  it('refuses with a 503 and a named code when the currency is unknown, never assuming one', async () => {
    await expect(resolveTenantCurrency(identity(null), undefined, ctx)).rejects.toMatchObject({
      status: 503,
      response: { code: 'TENANT_CURRENCY_UNKNOWN' },
    });
    await expect(resolveTenantCurrency(identity(null), 'NPR', ctx)).rejects.toMatchObject({
      response: { code: 'TENANT_CURRENCY_UNKNOWN' },
    });
  });

  it('refuses a request that names another currency', async () => {
    await expect(resolveTenantCurrency(identity('USD'), 'NPR', ctx)).rejects.toMatchObject({
      status: 400,
      response: { code: 'TENANT_CURRENCY_MISMATCH' },
    });
  });
});
