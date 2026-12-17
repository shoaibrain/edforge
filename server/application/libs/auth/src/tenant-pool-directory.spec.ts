import { TenantPoolDirectory } from './tenant-pool-directory';

const SHARED = () => ({ userPoolId: 'shared-pool', appClientId: 'shared-client' });
const failing = (name: string) => ({ send: jest.fn(async () => { throw Object.assign(new Error(name), { name }); }) });
const holding = (value: unknown) => ({ send: jest.fn(async () => ({ Parameter: { Value: JSON.stringify(value) } })) });

describe('#1785 tenant pool directory', () => {
  it('uses the tenant\'s own pool and client when one is published for it, and caches it', async () => {
    const ssm = holding({ userPoolId: 'own-pool', appClientId: 'own-client', tenantId: 't1' });
    const dir = new TenantPoolDirectory(SHARED, ssm);
    expect(await dir.poolFor('t1')).toEqual({ userPoolId: 'own-pool', appClientId: 'own-client' });
    expect(await dir.userPoolIdFor('t1')).toBe('own-pool');
    expect(ssm.send).toHaveBeenCalledTimes(1);
    expect((ssm.send.mock.calls[0] as unknown as [{ input: { Name: string } }])[0].input.Name).toBe('/edforge/tenant-idp/tenant-t1');
  });

  it('uses the shared pool when no parameter exists or the role may not read the path', async () => {
    expect(await new TenantPoolDirectory(SHARED, failing('ParameterNotFound')).poolFor('t1')).toEqual(SHARED());
    expect(await new TenantPoolDirectory(SHARED, failing('AccessDeniedException')).userPoolIdFor('t1')).toBe('shared-pool');
  });

  it('throws rather than guess on any other failure or a parameter naming another tenant', async () => {
    await expect(new TenantPoolDirectory(SHARED, failing('ThrottlingException')).poolFor('t1')).rejects.toThrow('ThrottlingException');
    await expect(new TenantPoolDirectory(SHARED, holding({ userPoolId: 'p', appClientId: 'c', tenantId: 't2' })).poolFor('t1')).rejects.toThrow('another tenant');
    await expect(new TenantPoolDirectory(SHARED, holding({ userPoolId: 'p', tenantId: 't1' })).poolFor('t1')).rejects.toThrow('malformed');
  });

  it('re-reads after the cache expires', async () => {
    let t = 0;
    const ssm = failing('ParameterNotFound');
    const dir = new TenantPoolDirectory(SHARED, ssm, () => t);
    await dir.poolFor('t1');
    await dir.poolFor('t1');
    t += TenantPoolDirectory.TTL_MS;
    await dir.poolFor('t1');
    expect(ssm.send).toHaveBeenCalledTimes(2);
  });
});
