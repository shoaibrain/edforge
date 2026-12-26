/**
 * CORE-9.B02 (SEC-10) — finance refuses a revoked identity session (the
 * `sessionRevoke` flag went in CORE-10.B99): it reads the authentication's SESSION row through the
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
  afterEach(() => jest.restoreAllMocks());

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

  it('refuses a sign-in that never registered a session, made before access was removed', async () => {
    const send = jest.fn().mockImplementation(async (cmd) => {
      const key = (cmd.params ?? cmd.input).ExpressionAttributeValues[':k'];
      return { Items: key === 'USER#u1' ? [{ accessEndedAt: 1000 }] : [] };
    });
    const reader = new IdentitySessionReader(jest.fn().mockResolvedValue({ send }));
    const claims = { userId: 'u1', tenantId: 't1', tokenHash: 'h', bearer: 'b' };
    await expect(reader.isRevoked({ ...claims, authTime: 999 })).resolves.toBe(true);
    await expect(reader.isRevoked({ ...claims, originJti: 'o-1', authTime: 1001 })).resolves.toBe(false);
  });

  it('no session row and no removal is not revoked', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const reader = new IdentitySessionReader(jest.fn().mockResolvedValue({ send }));
    await expect(reader.isRevoked({ userId: 'u1', tenantId: 't1', originJti: 'o-1', tokenHash: 'h', bearer: 'b' })).resolves.toBe(false);
    await expect(reader.isRevoked({ userId: 'u1', tenantId: 't1', tokenHash: 'h', bearer: 'b' })).resolves.toBe(false);
  });

  it('a revoked session is 401; a live one passes', async () => {
    const isRevoked = jest.spyOn(IdentitySessionReader.prototype, 'isRevoked').mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(new RevokedSessionGuard().canActivate(http(bearer('o-1')))).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(new RevokedSessionGuard().canActivate(http(bearer('o-2')))).resolves.toBe(true);
    expect(isRevoked).toHaveBeenCalledTimes(2);
  });
});
