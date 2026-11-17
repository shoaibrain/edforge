/**
 * CORE-9.B02 (SEC-10) — finance refuses a revoked identity session (flag
 * `sessionRevoke`): it reads the authentication's SESSION row through the
 * caller's tenant session, with an exact-key Query (the existing identity
 * Query grant, limited by LeadingKeys).
 */
import { ExecutionContext, Logger, UnauthorizedException } from '@nestjs/common';
import { sessionIdForOrigin } from '@app/auth';
import { IdentitySessionReader, RevokedSessionGuard } from './revoked-session.guard';

const bearer = (originJti?: string) =>
  `h.${Buffer.from(JSON.stringify({ sub: 'u1', 'custom:tenantId': 't1', ...(originJti && { origin_jti: originJti }) })).toString('base64url')}.s`;
const http = (token: string) => ({ switchToHttp: () => ({ getRequest: () => ({ headers: { authorization: `Bearer ${token}` } }) }) }) as unknown as ExecutionContext;

describe('finance RevokedSessionGuard (CORE-9.B02)', () => {
  beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {}));
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.restoreAllMocks(); });

  it('queries the exact origin SESSION key through the caller\'s tenant session', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [{ status: 'revoked' }] });
    const clientFor = jest.fn().mockResolvedValue({ send });
    const reader = new IdentitySessionReader(clientFor, { IDENTITY_TABLE_NAME: 'edforge-identity-basic' });
    await expect(reader.isRevoked({ userId: 'u1', tenantId: 't1', originJti: 'o-1', tokenHash: 'h', bearer: 'jwt' })).resolves.toBe(true);
    expect(clientFor).toHaveBeenCalledWith('t1', 'jwt');
    const cmd = send.mock.calls[0][0];
    expect(cmd.params ?? cmd.input).toMatchObject({
      TableName: 'edforge-identity-basic',
      KeyConditionExpression: 'tenantId = :t AND entityKey = :k',
      ExpressionAttributeValues: { ':t': 't1', ':k': `SESSION#${sessionIdForOrigin('u1', 'o-1')}` },
    });
  });

  it('no row, or no origin_jti, is not revoked', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const reader = new IdentitySessionReader(jest.fn().mockResolvedValue({ send }));
    await expect(reader.isRevoked({ userId: 'u1', tenantId: 't1', originJti: 'o-1', tokenHash: 'h', bearer: 'b' })).resolves.toBe(false);
    await expect(reader.isRevoked({ userId: 'u1', tenantId: 't1', tokenHash: 'h', bearer: 'b' })).resolves.toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('flag on: a revoked session is 401; flag off: nothing is read', async () => {
    const isRevoked = jest.spyOn(IdentitySessionReader.prototype, 'isRevoked').mockResolvedValue(true);
    await expect(new RevokedSessionGuard().canActivate(http(bearer('o-1')))).resolves.toBe(true);
    expect(isRevoked).not.toHaveBeenCalled();
    process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: { sessionRevoke: 'on' } });
    await expect(new RevokedSessionGuard().canActivate(http(bearer('o-1')))).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
