/**
 * CORE-9.B02 (SEC-10) — the shared revoked-session gate: a revoked session
 * is 401; the answer is cached per token for a short window; a failed read,
 * no bearer or an undecodable one passes; with the gate disabled nothing is
 * read. `sessionIdForOrigin` is stable, so every service finds the row
 * identity wrote for the authentication.
 */
import { UnauthorizedException, Logger } from '@nestjs/common';
import { SessionRevocationGate, revocationClaims, sessionIdForOrigin } from './session-revocation';

const bearer = (over: Record<string, unknown> = {}) =>
  `h.${Buffer.from(JSON.stringify({ sub: 'u1', 'custom:tenantId': 't1', origin_jti: 'o-1', ...over })).toString('base64url')}.s`;

describe('session revocation gate (CORE-9.B02)', () => {
  let now = 1_000;
  beforeEach(() => { now = 1_000; jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());
  const gate = (isRevoked: jest.Mock, enabled?: () => Promise<boolean>) =>
    new SessionRevocationGate({ isRevoked }, { name: 'test', enabled, ttlMs: 30_000, now: () => now });

  it('a revoked session is 401, and the answer is cached until the window ends', async () => {
    const isRevoked = jest.fn().mockResolvedValue(true);
    const g = gate(isRevoked);
    await expect(g.check(bearer())).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(g.check(bearer())).rejects.toBeInstanceOf(UnauthorizedException);
    expect(isRevoked).toHaveBeenCalledTimes(1);
    now += 30_001;
    await expect(g.check(bearer())).rejects.toBeInstanceOf(UnauthorizedException);
    expect(isRevoked).toHaveBeenCalledTimes(2);
  });

  it('the store gets the decoded claims', async () => {
    const isRevoked = jest.fn().mockResolvedValue(false);
    await gate(isRevoked).check(bearer());
    expect(isRevoked.mock.calls[0][0]).toMatchObject({ userId: 'u1', tenantId: 't1', originJti: 'o-1', tokenHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it('a failed read passes (fail open); no bearer or an undecodable one passes without a read', async () => {
    const isRevoked = jest.fn().mockRejectedValue(new Error('throttled'));
    await expect(gate(isRevoked).check(bearer())).resolves.toBeUndefined();
    const untouched = jest.fn();
    await gate(untouched).check('');
    await gate(untouched).check('not-a-jwt');
    await gate(untouched).check(bearer({ 'custom:tenantId': undefined }));
    expect(untouched).not.toHaveBeenCalled();
  });

  it('disabled: nothing is read', async () => {
    const isRevoked = jest.fn().mockResolvedValue(true);
    await expect(gate(isRevoked, async () => false).check(bearer())).resolves.toBeUndefined();
    expect(isRevoked).not.toHaveBeenCalled();
  });

  it('sessionIdForOrigin is stable per user and authentication, and differs otherwise', () => {
    expect(sessionIdForOrigin('u1', 'o-1')).toBe(sessionIdForOrigin('u1', 'o-1'));
    expect(sessionIdForOrigin('u1', 'o-1')).not.toBe(sessionIdForOrigin('u1', 'o-2'));
    expect(sessionIdForOrigin('u1', 'o-1')).not.toBe(sessionIdForOrigin('u2', 'o-1'));
    expect(revocationClaims(bearer({ origin_jti: undefined }))).not.toHaveProperty('originJti');
  });
});
