/**
 * CORE-9.B02 (SEC-10) — academics refuses a revoked identity session (the
 * `sessionRevoke` flag went in CORE-10.B99): it reads the authentication's SESSION row in the
 * identity table with the task role's existing GetItem grant.
 */
import { ExecutionContext, Logger, UnauthorizedException } from '@nestjs/common';
import { sessionIdForOrigin } from '@app/auth';
import { IdentitySessionReader, RevokedSessionGuard } from './revoked-session.guard';

const bearer = (originJti?: string) =>
  `h.${Buffer.from(JSON.stringify({ sub: 'u1', 'custom:tenantId': 't1', ...(originJti && { origin_jti: originJti }) })).toString('base64url')}.s`;
const http = (token: string) => ({ switchToHttp: () => ({ getRequest: () => ({ headers: { authorization: `Bearer ${token}` } }) }) }) as unknown as ExecutionContext;

describe('academics RevokedSessionGuard (CORE-9.B02)', () => {
  beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {}));
  afterEach(() => jest.restoreAllMocks());

  it('reads the origin SESSION row of the identity table and reports revoked', async () => {
    const reader = new IdentitySessionReader({ IDENTITY_TABLE_NAME: 'edforge-identity-basic' });
    const send = jest.fn().mockResolvedValue({ Item: { status: 'revoked' } });
    Object.assign(reader, { doc: { send } });
    await expect(reader.isRevoked({ userId: 'u1', tenantId: 't1', originJti: 'o-1', tokenHash: 'h', bearer: 'b' })).resolves.toBe(true);
    const cmd = send.mock.calls[0][0];
    expect(cmd.params ?? cmd.input).toMatchObject({ TableName: 'edforge-identity-basic', Key: { tenantId: 't1', entityKey: `SESSION#${sessionIdForOrigin('u1', 'o-1')}` } });
  });

  it('refuses a sign-in that never registered a session, made before access was removed', async () => {
    const reader = new IdentitySessionReader({});
    const send = jest.fn().mockImplementation(async (cmd) => {
      const { entityKey } = (cmd.params ?? cmd.input).Key;
      return { Item: entityKey === 'USER#u1' ? { accessEndedAt: 1000 } : undefined };
    });
    Object.assign(reader, { doc: { send } });
    const claims = { userId: 'u1', tenantId: 't1', tokenHash: 'h', bearer: 'b' };
    for (const originJti of [undefined, 'o-1']) {
      await expect(reader.isRevoked({ ...claims, originJti, authTime: 999 })).resolves.toBe(true);
      await expect(reader.isRevoked({ ...claims, originJti, authTime: 1001 })).resolves.toBe(false);
    }
  });

  it('a revoked session is 401; a live one passes', async () => {
    const isRevoked = jest.spyOn(IdentitySessionReader.prototype, 'isRevoked').mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(new RevokedSessionGuard().canActivate(http(bearer('o-1')))).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(new RevokedSessionGuard().canActivate(http(bearer('o-2')))).resolves.toBe(true);
    expect(isRevoked).toHaveBeenCalledTimes(2);
  });
});
