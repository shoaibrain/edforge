/**
 * CORE-8.B08 (LC-15) — session rows keyed by Cognito's origin_jti: a reload
 * or a refreshed token of the same authentication updates its row (rebound
 * to the current token) instead of creating one; a new sign-in creates one.
 * The revoked-session gate checks the authentication's row, so a token
 * refreshed after a revoke is refused too.
 */
import { ExecutionContext, ForbiddenException, Logger, UnauthorizedException } from '@nestjs/common';
import { createHash } from 'crypto';
import { SecurityService } from './security.service';
import { SessionRevokedGuard } from '../common/guards/session-revoked.guard';
import { sessionIdForOrigin } from '../common/entities/session.entity';
import { LifecycleTable } from '../staff/staff-lifecycle-table.fixture';

const T = 'tenant-1';
const U = 'user-1';
const jwt = (originJti: string, n: number) =>
  `h.${Buffer.from(JSON.stringify({ sub: U, 'custom:tenantId': T, origin_jti: originJti, auth_time: 1794900000, iat: 1794900000 + n, exp: 1894900000 + n })).toString('base64url')}.s${n}`;
const ctx = (token: string) => ({ tenantId: T, userId: U, email: '', globalRole: 'TenantUser', jwtToken: token }) as never;
const hash = (t: string) => createHash('sha256').update(t).digest('hex');

class SessionTable extends LifecycleTable {
  async queryGSI(_c: unknown, _i: string, pk: string) {
    return { items: [...this.rows.values()].filter((r) => r.gsi2pk === pk) };
  }
  async putItem(_c: unknown, item: Record<string, unknown>, cond?: string) {
    if (cond === 'attribute_not_exists(entityKey)' && this.rows.has(`${item.tenantId}|${item.entityKey}`)) {
      throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
    }
    return super.putItem(_c, item);
  }
}

function setup() {
  const table = new SessionTable();
  table.rows.set(`${T}|USER#${U}`, { tenantId: T, entityKey: `USER#${U}`, entityType: 'USER', userId: U, status: 'active' });
  const svc = new SecurityService(table as never);
  jest.spyOn(svc, 'recordLoginEvent').mockResolvedValue(undefined as never);
  const sessions = () => [...table.rows.values()].filter((r) => r.entityType === 'SESSION');
  return { table, svc, sessions };
}

describe('session rows keyed by origin_jti (CORE-8.B08)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('ten reloads and a token refresh of one sign-in leave one row, bound to the latest token', async () => {
    const { svc, sessions } = setup();
    const first = await svc.registerSession(U, ctx(jwt('o-1', 0)), { userAgent: 'jest' });
    for (let i = 0; i < 10; i++) await svc.registerSession(U, ctx(jwt('o-1', 0)), { userAgent: 'jest' });
    const refreshed = jwt('o-1', 3600);
    const after = await svc.registerSession(U, ctx(refreshed), { userAgent: 'jest' });
    expect(sessions()).toHaveLength(1);
    expect(after.sessionId).toBe(first.sessionId);
    expect(first.sessionId).toBe(sessionIdForOrigin(U, 'o-1'));
    expect(sessions()[0]).toMatchObject({ originJti: 'o-1', accessTokenHash: hash(refreshed), gsi2pk: `TOKEN#${hash(refreshed)}` });
  });

  it('a new sign-in (new origin_jti) creates its own row', async () => {
    const { svc, sessions } = setup();
    await svc.registerSession(U, ctx(jwt('o-1', 0)), {});
    await svc.registerSession(U, ctx(jwt('o-2', 0)), {});
    expect(sessions().map((s) => s.originJti).sort()).toEqual(['o-1', 'o-2']);
  });

  it('a revoked authentication cannot re-register, even with a refreshed token', async () => {
    const { svc, table } = setup();
    const s = await svc.registerSession(U, ctx(jwt('o-1', 0)), {});
    table.rows.set(`${T}|SESSION#${s.sessionId}`, { ...table.rows.get(`${T}|SESSION#${s.sessionId}`)!, status: 'revoked' });
    await expect(svc.registerSession(U, ctx(jwt('o-1', 3600)), {})).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('two registrations of one sign-in at once: the loser returns the row the winner created', async () => {
    const { svc, table, sessions } = setup();
    await svc.registerSession(U, ctx(jwt('o-1', 0)), {});
    // The second request read before the first one's row existed.
    jest.spyOn(table, 'getItem').mockResolvedValueOnce(null as never);
    const second = await svc.registerSession(U, ctx(jwt('o-1', 5)), {});
    expect(sessions()).toHaveLength(1);
    expect(second.sessionId).toBe(sessionIdForOrigin(U, 'o-1'));
  });

  it('a token without origin_jti keeps the token-hash path', async () => {
    const { svc, sessions } = setup();
    const token = `h.${Buffer.from(JSON.stringify({ sub: U, exp: 1894900000 })).toString('base64url')}.s`;
    await svc.registerSession(U, ctx(token), {});
    await svc.registerSession(U, ctx(token), {});
    expect(sessions()).toHaveLength(1);
    expect(sessions()[0]).not.toHaveProperty('originJti');
  });
});

describe('the revoked-session gate covers refreshed tokens (CORE-8.B08, helps SEC-10)', () => {
  const http = (token: string) => ({ switchToHttp: () => ({ getRequest: () => ({ headers: { authorization: `Bearer ${token}` } }) }) }) as unknown as ExecutionContext;
  beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {}));
  afterEach(() => jest.restoreAllMocks());

  it('a token refreshed after its authentication was revoked is 401', async () => {
    const { svc, table } = setup();
    const s = await svc.registerSession(U, ctx(jwt('o-1', 0)), {});
    table.rows.set(`${T}|SESSION#${s.sessionId}`, { ...table.rows.get(`${T}|SESSION#${s.sessionId}`)!, status: 'revoked' });
    const guard = new SessionRevokedGuard(table as never);
    await expect(guard.canActivate(http(jwt('o-1', 7200)))).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('a live authentication passes without the token-hash lookup', async () => {
    const { svc, table } = setup();
    await svc.registerSession(U, ctx(jwt('o-1', 0)), {});
    const gsi = jest.spyOn(table, 'queryGSI');
    await expect(new SessionRevokedGuard(table as never).canActivate(http(jwt('o-1', 60)))).resolves.toBe(true);
    expect(gsi).not.toHaveBeenCalled();
  });

  it('no origin row: falls back to the token-hash lookup as before', async () => {
    const { table } = setup();
    const gsi = jest.spyOn(table, 'queryGSI');
    await expect(new SessionRevokedGuard(table as never).canActivate(http(jwt('o-unknown', 0)))).resolves.toBe(true);
    expect(gsi).toHaveBeenCalledTimes(1);
  });
});
