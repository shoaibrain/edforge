import { TrustedPools, issuerOf, tenantPoolsFrom } from './trusted-pools';

const REGION = 'ap-south-1';
const SHARED = { issuer: issuerOf(REGION, 'shared-pool'), appClientId: 'shared-client' };
const entry = (userPoolId: string, appClientId: string, tenantId?: string) => JSON.stringify({ userPoolId, appClientId, ...(tenantId ? { tenantId } : {}) });

function ssmWith(values: string[] | Error) {
  const send = jest.fn(async () => {
    if (values instanceof Error) throw values;
    return { Parameters: values.map((Value) => ({ Value })) };
  });
  return { send };
}

describe('#1785 trusted pools (services)', () => {
  it('keeps tenant pools only, and drops a pool published for two tenants', () => {
    const pools = tenantPoolsFrom(
      [entry('shared-pool', 'shared-client'), entry('pool-a', 'client-a', 'tenant-a'), entry('pool-b', 'client-b', 'tenant-b'), entry('pool-b', 'client-b', 'tenant-c'), 'not json', undefined],
      REGION,
    );
    expect([...pools.keys()]).toEqual([issuerOf(REGION, 'pool-a')]);
    expect(pools.get(issuerOf(REGION, 'pool-a'))).toEqual({ issuer: issuerOf(REGION, 'pool-a'), appClientId: 'client-a', tenantId: 'tenant-a' });
  });

  it('resolves the shared pool without reading SSM', async () => {
    const ssm = ssmWith([]);
    const pools = new TrustedPools(SHARED, REGION, ssm);
    expect(await pools.resolve(SHARED.issuer)).toBe(SHARED);
    expect(await pools.resolve(undefined)).toBeUndefined();
    expect(ssm.send).not.toHaveBeenCalled();
  });

  it('resolves a tenant pool from SSM and caches it', async () => {
    const ssm = ssmWith([entry('pool-a', 'client-a', 'tenant-a')]);
    let t = 1_000_000;
    const pools = new TrustedPools(SHARED, REGION, ssm, () => t);
    expect((await pools.resolve(issuerOf(REGION, 'pool-a')))?.tenantId).toBe('tenant-a');
    expect(await pools.resolve(issuerOf(REGION, 'unknown'))).toBeUndefined();
    expect(ssm.send).toHaveBeenCalledTimes(1);
    t += TrustedPools.TTL_MS;
    await pools.resolve(issuerOf(REGION, 'unknown'));
    expect(ssm.send).toHaveBeenCalledTimes(2);
  });

  it('names the own pool of a tenant that has one, and nothing for others', async () => {
    const pools = new TrustedPools(SHARED, REGION, ssmWith([entry('pool-a', 'client-a', 'tenant-a')]));
    expect(await pools.ownPoolIssuerOf('tenant-a')).toBe(issuerOf(REGION, 'pool-a'));
    expect(await pools.ownPoolIssuerOf('tenant-b')).toBeUndefined();
    expect(await pools.ownPoolIssuerOf(undefined)).toBeUndefined();
  });

  it('never lets a parameter re-point the shared pool to a tenant', async () => {
    const pools = new TrustedPools(SHARED, REGION, ssmWith([entry('shared-pool', 'shared-client', 'tenant-a')]));
    expect(await pools.resolve(issuerOf(REGION, 'other'))).toBeUndefined();
    expect((await pools.resolve(SHARED.issuer))?.tenantId).toBeUndefined();
  });

  it('trusts no tenant pool when SSM cannot be read, backs off, and drops a stale set', async () => {
    let t = 1_000_000;
    let fail = false;
    const ssm = { send: jest.fn(async () => { if (fail) throw new Error('AccessDenied'); return { Parameters: [{ Value: entry('pool-a', 'client-a', 'tenant-a') }] }; }) };
    const pools = new TrustedPools(SHARED, REGION, ssm, () => t);
    const a = issuerOf(REGION, 'pool-a');
    expect(await pools.resolve(a)).toBeDefined();
    fail = true;
    t += TrustedPools.TTL_MS;
    expect(await pools.resolve(a)).toBeDefined();
    const calls = ssm.send.mock.calls.length;
    await pools.resolve(a);
    expect(ssm.send.mock.calls.length).toBe(calls);
    t += TrustedPools.MAX_STALE_MS;
    expect(await pools.resolve(a)).toBeUndefined();

    const denied = new TrustedPools(SHARED, REGION, ssmWith(new Error('AccessDenied')), () => t);
    expect(await denied.resolve(a)).toBeUndefined();
  });
});
