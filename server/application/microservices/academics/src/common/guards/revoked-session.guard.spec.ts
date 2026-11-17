/**
 * CORE-9.B02 (SEC-10) — academics refuses a revoked identity session (flag
 * `sessionRevoke`): it reads the authentication's SESSION row in the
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
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.restoreAllMocks(); });

  it('reads the origin SESSION row of the identity table and reports revoked', async () => {
    const reader = new IdentitySessionReader({ IDENTITY_TABLE_NAME: 'edforge-identity-basic' });
    const send = jest.fn().mockResolvedValue({ Item: { status: 'revoked' } });
    Object.assign(reader, { doc: { send } });
    await expect(reader.isRevoked({ userId: 'u1', tenantId: 't1', originJti: 'o-1', tokenHash: 'h', bearer: 'b' })).resolves.toBe(true);
    const cmd = send.mock.calls[0][0];
    expect(cmd.params ?? cmd.input).toMatchObject({ TableName: 'edforge-identity-basic', Key: { tenantId: 't1', entityKey: `SESSION#${sessionIdForOrigin('u1', 'o-1')}` } });
  });

  it('a token without origin_jti passes without a read', async () => {
    const reader = new IdentitySessionReader();
    const send = jest.fn();
    Object.assign(reader, { doc: { send } });
    await expect(reader.isRevoked({ userId: 'u1', tenantId: 't1', tokenHash: 'h', bearer: 'b' })).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('flag on: a revoked session is 401; flag off: nothing is read', async () => {
    const guard = new RevokedSessionGuard();
    const isRevoked = jest.spyOn(IdentitySessionReader.prototype, 'isRevoked').mockResolvedValue(true);
    await expect(guard.canActivate(http(bearer('o-1')))).resolves.toBe(true);
    expect(isRevoked).not.toHaveBeenCalled();
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { sessionRevoke: 'on' } });
    await expect(new RevokedSessionGuard().canActivate(http(bearer('o-1')))).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
