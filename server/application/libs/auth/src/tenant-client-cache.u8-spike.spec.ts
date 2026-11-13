/**
 * FIN-2.25 spike (U-8): a long bulk job carries the operator's JWT and asks
 * this cache for a client before every student. The client vended at the
 * start is reused until REFRESH_BEFORE_EXPIRY_MS before its STS credentials
 * expire (40 min into a 60 min session); the cache then re-vends, and the
 * token vending machine validates the JWT again.
 *
 * Scope (corrected after review): this cache is the later, smaller failure.
 * The first one is earlier and per student: the bulk run calls academics'
 * strict student lookup through the tenant API for every student with the
 * operator's JWT, so once that token expires every remaining student fails
 * (503) long before the credentials need re-vending; and an SQS redelivery
 * of the job carries the token it was enqueued with, which may be older
 * still. #755 is rescoped to those identity calls. This spec pins only the
 * credential-cache step.
 *
 * Executed here with a TVM that refuses an expired token, as the real one's
 * validateJwt does.
 */
import { TenantClientCache, REFRESH_BEFORE_EXPIRY_MS } from './tenant-client-cache';

const mockAssumeRole = jest.fn();
jest.mock('./token-vending-machine', () => ({
  TokenVendingMachine: class {
    assumeRole(jwtToken: string, ttl: number) {
      return mockAssumeRole(jwtToken, ttl);
    }
  },
}));

const T0 = Date.parse('2026-11-13T10:00:00Z');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

/** A fake operator token that expires at `expMs`. */
const tokenExpiringAt = (expMs: number) => `jwt-exp-${expMs}`;

describe('FIN-2.25 spike — a bulk job outliving the operator token (U-8)', () => {
  let cache: TenantClientCache<{ id: string }>;

  beforeEach(() => {
    jest.useFakeTimers({ now: T0 });
    mockAssumeRole.mockReset();
    mockAssumeRole.mockImplementation(async (jwt: string) => {
      const exp = Number(jwt.replace('jwt-exp-', ''));
      if (Date.now() >= exp) throw new Error('Token expired');
      return JSON.stringify({
        AccessKeyId: 'AKID',
        SecretAccessKey: 'secret',
        SessionToken: `session-${Date.now()}`,
        Expiration: new Date(Date.now() + HOUR).toISOString(),
      });
    });
    cache = new TenantClientCache(() => ({ id: `client-${Date.now()}` }));
  });

  afterEach(() => jest.useRealTimers());

  it('confirmed: a job still running after the token expires and past the refresh margin loses its client', async () => {
    // The operator's ID token has 30 minutes left when the job starts.
    const jwt = tokenExpiringAt(T0 + 30 * MIN);
    const first = await cache.get('tenant-a', jwt);

    // 35 min in: token expired, but the vended STS client is still reused.
    jest.setSystemTime(T0 + 35 * MIN);
    expect(await cache.get('tenant-a', jwt)).toBe(first);

    // At the refresh margin the cache re-vends and the TVM refuses the expired token.
    jest.setSystemTime(T0 + HOUR - REFRESH_BEFORE_EXPIRY_MS);
    await expect(cache.get('tenant-a', jwt)).rejects.toThrow('Token expired');
    expect(mockAssumeRole).toHaveBeenCalledTimes(2);
  });

  it('a job that finishes before the refresh margin never notices an expired token', async () => {
    const jwt = tokenExpiringAt(T0 + 5 * MIN);
    const first = await cache.get('tenant-a', jwt);
    jest.setSystemTime(T0 + HOUR - REFRESH_BEFORE_EXPIRY_MS - 1);
    expect(await cache.get('tenant-a', jwt)).toBe(first);
    expect(mockAssumeRole).toHaveBeenCalledTimes(1);
  });

  it('a token still valid at the refresh margin re-vends cleanly', async () => {
    const jwt = tokenExpiringAt(T0 + 2 * HOUR);
    const first = await cache.get('tenant-a', jwt);
    jest.setSystemTime(T0 + HOUR - REFRESH_BEFORE_EXPIRY_MS);
    const second = await cache.get('tenant-a', jwt);
    expect(second).not.toBe(first);
  });
});
