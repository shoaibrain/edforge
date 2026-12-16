import { migrateGatewayCredentials, LegacyRow, MigrationDeps } from './migrate-gateway-credentials';

const REF = /^\/edforge\/payment-gateways\/t1\/s1\/esewa\/v[0-9a-f]{16}$/;

function deps(rows: LegacyRow[], secrets: Record<string, string> = {}, updateOk = true) {
  const lines: string[] = [];
  const store = { ...secrets };
  const putSecret = jest.fn(async (n: string, v: string) => { store[n] = v; });
  const updateRow = jest.fn(async () => updateOk);
  const d: MigrationDeps = {
    scan: async () => ({ items: rows }),
    putSecret,
    getSecret: async (n) => store[n],
    updateRow,
    log: (l) => lines.push(l),
  };
  return { d, lines, putSecret, updateRow, store };
}

const legacy = (over: Partial<LegacyRow> = {}): LegacyRow => ({
  tenantId: 't1', entityKey: 'GATEWAY_CONFIG#s1#esewa', schoolId: 's1', gateway: 'esewa', version: 4,
  credentials: { secretKey: 'sk-secret', merchantCode: 'EPAY' }, ...over,
});

describe('migrate-gateway-credentials', () => {
  it('dry run writes nothing and never prints a value', async () => {
    const { d, lines, putSecret, updateRow } = deps([legacy()]);
    const res = await migrateGatewayCredentials(d, { phase: 'copy', apply: false });
    expect(res.found).toBe(1);
    expect(putSecret).not.toHaveBeenCalled();
    expect(updateRow).not.toHaveBeenCalled();
    expect(lines.join('\n')).not.toMatch(/sk-secret|EPAY/);
  });

  it('copy writes SSM, then points the row at it, keeping the plaintext, version-checked', async () => {
    const { d, putSecret, updateRow, store } = deps([legacy()]);
    const res = await migrateGatewayCredentials(d, { phase: 'copy', apply: true });
    expect(res.migrated).toBe(1);
    const name = putSecret.mock.calls[0][0];
    expect(name).toMatch(REF);
    expect(JSON.parse(store[name])).toEqual({ secretKey: 'sk-secret', merchantCode: 'EPAY' });
    expect(updateRow).toHaveBeenCalledWith(expect.anything(), { keys: ['merchantCode', 'secretKey'], ref: name, removePlaintext: false, expectedVersion: 4 });
    expect(putSecret.mock.invocationCallOrder[0]).toBeLessThan(updateRow.mock.invocationCallOrder[0]);
  });

  it('copy skips rows already copied, other tenants, and rows with no text values', async () => {
    const { d, putSecret, lines } = deps([
      legacy({ credentialsRef: '/x' }),
      legacy({ tenantId: 't2' }),
      legacy({ entityKey: 'GATEWAY_CONFIG#s2#esewa', schoolId: 's2', credentials: { cert: 42, secretKey: '****' } }),
    ]);
    const res = await migrateGatewayCredentials(d, { phase: 'copy', apply: true, tenantId: 't1' });
    expect(res).toMatchObject({ found: 1, migrated: 0, skipped: 1 });
    expect(putSecret).not.toHaveBeenCalled();
    expect(lines.join('\n')).toContain('non-text, masked or blank fields not moved=[cert,secretKey]');
  });

  it('remove drops the plaintext when SSM holds the same values', async () => {
    const ref = '/edforge/payment-gateways/t1/s1/esewa/v0000000000000001';
    const { d, putSecret, updateRow } = deps([legacy({ credentialsRef: ref })], { [ref]: JSON.stringify({ merchantCode: 'EPAY', secretKey: 'sk-secret' }) });
    await migrateGatewayCredentials(d, { phase: 'remove', apply: true });
    expect(putSecret).not.toHaveBeenCalled();
    expect(updateRow).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ ref, removePlaintext: true }));
  });

  it('remove first copies plaintext the old code saved after the copy', async () => {
    const ref = '/edforge/payment-gateways/t1/s1/esewa/v0000000000000001';
    const { d, putSecret, updateRow } = deps([legacy({ credentialsRef: ref })], { [ref]: JSON.stringify({ secretKey: 'older' }) });
    await migrateGatewayCredentials(d, { phase: 'remove', apply: true });
    const name = putSecret.mock.calls[0][0];
    expect(name).not.toBe(ref);
    expect(updateRow).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ ref: name, removePlaintext: true }));
  });

  it('reports a conflict when the row changed since the scan', async () => {
    const { d, lines } = deps([legacy()], {}, false);
    const res = await migrateGatewayCredentials(d, { phase: 'copy', apply: true });
    expect(res).toMatchObject({ migrated: 0, conflicts: 1 });
    expect(lines.join('\n')).toContain('CONFLICT');
  });
});
