import { migrateGatewayCredentials, LegacyRow } from './migrate-gateway-credentials';

const rows: LegacyRow[] = [
  { tenantId: 't1', entityKey: 'GATEWAY_CONFIG#s1#esewa', schoolId: 's1', gateway: 'esewa', credentials: { secretKey: 'sk-secret' } },
  { tenantId: 't2', entityKey: 'GATEWAY_CONFIG#s2#khalti', schoolId: 's2', gateway: 'khalti', credentials: { secretKey: 'sk-2' } },
  { tenantId: 't1', entityKey: 'GATEWAY_CONFIG#s3#esewa', schoolId: 's3', gateway: 'esewa' },
];

function deps() {
  const lines: string[] = [];
  const putSecret = jest.fn(async () => undefined);
  const updateRow = jest.fn(async () => undefined);
  return { lines, putSecret, updateRow, d: { scan: async () => ({ items: rows }), putSecret, updateRow, log: (l: string) => lines.push(l) } };
}

describe('migrate-gateway-credentials', () => {
  it('dry run (default) writes nothing and never prints a value', async () => {
    const { d, lines, putSecret, updateRow } = deps();
    const res = await migrateGatewayCredentials(d, { apply: false });
    expect(res).toEqual({ found: 2, migrated: 0, skipped: 0 });
    expect(putSecret).not.toHaveBeenCalled();
    expect(updateRow).not.toHaveBeenCalled();
    expect(lines.join('\n')).not.toMatch(/sk-/);
  });

  it('apply writes SSM before the row, scoped by tenant', async () => {
    const { d, putSecret, updateRow } = deps();
    const res = await migrateGatewayCredentials(d, { apply: true, tenantId: 't1' });
    expect(res.migrated).toBe(1);
    expect(putSecret).toHaveBeenCalledWith('/edforge/payment-gateways/t1/s1/esewa', JSON.stringify({ secretKey: 'sk-secret' }));
    expect(updateRow).toHaveBeenCalledWith(rows[0], ['secretKey'], '/edforge/payment-gateways/t1/s1/esewa');
    expect(putSecret.mock.invocationCallOrder[0]).toBeLessThan(updateRow.mock.invocationCallOrder[0]);
  });
});
