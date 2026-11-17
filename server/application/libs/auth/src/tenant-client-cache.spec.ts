import { TenantClientCache, REFRESH_BEFORE_EXPIRY_MS, VendedCredentials } from './tenant-client-cache';

const mockAssumeRole = jest.fn();
const mockAssumeRoleForTenant = jest.fn();
jest.mock('./token-vending-machine', () => ({
  TokenVendingMachine: class {
    assumeRole(jwtToken: string, ttl: number) {
      return mockAssumeRole(jwtToken, ttl);
    }
    assumeRoleForTenant(tenantId: string, ttl: number) {
      return mockAssumeRoleForTenant(tenantId, ttl);
    }
  },
}));

const T0 = Date.parse('2026-11-12T10:00:00Z');
const HOUR = 60 * 60 * 1000;

function stsJson(id: string): string {
  return JSON.stringify({
    AccessKeyId: `AKID-${id}`,
    SecretAccessKey: `secret-${id}`,
    SessionToken: `session-${id}`,
    Expiration: new Date(Date.now() + HOUR).toISOString(),
  });
}

describe('TenantClientCache', () => {
  let createClient: jest.Mock<{ credentials: VendedCredentials }, [VendedCredentials]>;
  let cache: TenantClientCache<{ credentials: VendedCredentials }>;

  beforeEach(() => {
    jest.useFakeTimers({ now: T0 });
    mockAssumeRole.mockReset();
    mockAssumeRole.mockImplementation(async (jwt: string) => stsJson(jwt));
    createClient = jest.fn((credentials: VendedCredentials) => ({ credentials }));
    cache = new TenantClientCache(createClient);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('vends once for a 3600 s session and reuses the client for the same token and tenant', async () => {
    const first = await cache.get('tenant-a', 'jwt-1');
    const second = await cache.get('tenant-a', 'jwt-1');

    expect(mockAssumeRole).toHaveBeenCalledTimes(1);
    expect(mockAssumeRole).toHaveBeenCalledWith('jwt-1', 3600);
    expect(second).toBe(first);
    expect(first.credentials).toEqual({
      accessKeyId: 'AKID-jwt-1',
      secretAccessKey: 'secret-jwt-1',
      sessionToken: 'session-jwt-1',
    });
  });

  it('re-vends once the entry reaches the refresh margin before the credentials expire', async () => {
    const first = await cache.get('tenant-a', 'jwt-1');

    jest.setSystemTime(T0 + HOUR - REFRESH_BEFORE_EXPIRY_MS - 1);
    expect(await cache.get('tenant-a', 'jwt-1')).toBe(first);

    jest.setSystemTime(T0 + HOUR - REFRESH_BEFORE_EXPIRY_MS);
    const refreshed = await cache.get('tenant-a', 'jwt-1');

    expect(mockAssumeRole).toHaveBeenCalledTimes(2);
    expect(refreshed).not.toBe(first);
    expect(await cache.get('tenant-a', 'jwt-1')).toBe(refreshed);
  });

  it('never serves one token\'s client to a different token in the same tenant', async () => {
    const userA = await cache.get('tenant-a', 'jwt-user-a');
    const userB = await cache.get('tenant-a', 'jwt-user-b');

    expect(mockAssumeRole).toHaveBeenNthCalledWith(1, 'jwt-user-a', 3600);
    expect(mockAssumeRole).toHaveBeenNthCalledWith(2, 'jwt-user-b', 3600);
    expect(userB).not.toBe(userA);
    expect(userA.credentials.sessionToken).toBe('session-jwt-user-a');
    expect(userB.credentials.sessionToken).toBe('session-jwt-user-b');
  });

  it('never serves a client across tenants, even for the same token', async () => {
    const tenantA = await cache.get('tenant-a', 'jwt-1');
    const tenantB = await cache.get('tenant-b', 'jwt-1');

    expect(mockAssumeRole).toHaveBeenCalledTimes(2);
    expect(tenantB).not.toBe(tenantA);
  });

  it('does not keep the raw token as a cache key', async () => {
    await cache.get('tenant-a', 'jwt-secret-bearer');

    const keys = [...(cache as unknown as { entries: Map<string, unknown> }).entries.keys()];
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toContain('jwt-secret-bearer');
  });

  it('shares one AssumeRole between concurrent first calls for the same key', async () => {
    let resolveSts!: (json: string) => void;
    mockAssumeRole.mockImplementationOnce(
      () => new Promise<string>((resolve) => { resolveSts = resolve; }),
    );

    const pending = Array.from({ length: 5 }, () => cache.get('tenant-a', 'jwt-1'));
    resolveSts(stsJson('jwt-1'));
    const clients = await Promise.all(pending);

    expect(mockAssumeRole).toHaveBeenCalledTimes(1);
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(new Set(clients).size).toBe(1);
  });

  it('does not cache a failed AssumeRole', async () => {
    mockAssumeRole.mockRejectedValueOnce(new Error('getaddrinfo EBUSY sts.amazonaws.com'));

    await expect(cache.get('tenant-a', 'jwt-1')).rejects.toThrow('EBUSY');
    const client = await cache.get('tenant-a', 'jwt-1');

    expect(mockAssumeRole).toHaveBeenCalledTimes(2);
    expect(client.credentials.accessKeyId).toBe('AKID-jwt-1');
  });

  it('does not reuse a client whose credentials carry no expiry', async () => {
    mockAssumeRole.mockImplementation(async (jwt: string) =>
      JSON.stringify({ AccessKeyId: `AKID-${jwt}`, SecretAccessKey: 's', SessionToken: 't' }),
    );

    await cache.get('tenant-a', 'jwt-1');
    await cache.get('tenant-a', 'jwt-1');

    expect(mockAssumeRole).toHaveBeenCalledTimes(2);
  });

  it('prunes expired entries when it vends a new one', async () => {
    await cache.get('tenant-a', 'jwt-1');
    await cache.get('tenant-b', 'jwt-2');
    jest.setSystemTime(T0 + HOUR - REFRESH_BEFORE_EXPIRY_MS);

    await cache.get('tenant-c', 'jwt-3');

    const entries = (cache as unknown as { entries: Map<string, unknown> }).entries;
    expect([...entries.keys()]).toEqual([expect.stringMatching(/:tenant-c$/)]);
  });

  it('rejects, rather than throwing, for a token that is not a string', async () => {
    const result = cache.get('tenant-a', undefined as unknown as string);

    await expect(result).rejects.toMatchObject({ name: 'TypeError' });
    expect(mockAssumeRole).not.toHaveBeenCalled();
  });

  it('evicts the least recently used entry past the size bound', async () => {
    cache = new TenantClientCache(createClient, 2);

    await cache.get('tenant-a', 'jwt-1');
    await cache.get('tenant-a', 'jwt-2');
    await cache.get('tenant-a', 'jwt-1');
    await cache.get('tenant-a', 'jwt-3');
    expect(mockAssumeRole).toHaveBeenCalledTimes(3);

    await cache.get('tenant-a', 'jwt-1');
    expect(mockAssumeRole).toHaveBeenCalledTimes(3);

    await cache.get('tenant-a', 'jwt-2');
    expect(mockAssumeRole).toHaveBeenCalledTimes(4);
    expect((cache as unknown as { entries: Map<string, unknown> }).entries.size).toBe(2);
  });

  describe('getForTenant (CORE-5.B01)', () => {
    beforeEach(() => {
      mockAssumeRoleForTenant.mockReset();
      mockAssumeRoleForTenant.mockImplementation(async (tenantId: string) => stsJson(`job-${tenantId}`));
    });

    it('vends a tenant-tagged session once per tenant and reuses it, apart from any token\'s', async () => {
      const a = await cache.getForTenant('t1');
      const b = await cache.getForTenant('t1');
      const other = await cache.getForTenant('t2');
      expect(a).toBe(b);
      expect(other).not.toBe(a);
      expect(mockAssumeRoleForTenant.mock.calls).toEqual([['t1', 3600], ['t2', 3600]]);
      expect(a.credentials.accessKeyId).toBe('AKID-job-t1');
      expect(mockAssumeRole).not.toHaveBeenCalled();
    });
  });
});
