/**
 * CORE-2.B08 (SEC-09): a deactivated or expired school role must not produce a
 * data scope. Real academics IdentityClientService + DataScopeService over
 * identity's real role rows (access harness), under flag `revokedRoleNoScope`.
 */
import { ForbiddenException } from '@nestjs/common';
import { createAccessHarness, SCHOOL, TENANT } from '../../../../../test/access-harness';
import { DataScopeService } from './data-scope.service';

const withFlag = (mode?: string) => {
  if (mode === undefined) delete process.env.CORE_FLAGS_JSON;
  else process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { revokedRoleNoScope: mode } });
};

async function scopeFor(persona: 'InactiveRole' | 'ExpiredRole' | 'Principal') {
  const h = createAccessHarness({ service: 'academics' });
  const user = await h.persona(persona);
  const dataScope = new DataScopeService(h.identityClient, {} as never);
  const ctx = { tenantId: TENANT, userId: user.userId, email: '', role: user.globalRole, jwtToken: 'user-jwt' };
  return () => dataScope.resolveScope(user.userId, SCHOOL, ctx);
}

let lines: string[];
let write: jest.SpyInstance;
beforeEach(() => {
  lines = [];
  write = jest.spyOn(process.stdout, 'write').mockImplementation(((l: string) => {
    lines.push(String(l));
    return true;
  }) as never);
});
afterEach(() => {
  write.mockRestore();
  withFlag(undefined);
});

describe('revoked roles and data scope (CORE-2.B08)', () => {
  it.each(['InactiveRole', 'ExpiredRole'] as const)('%s, flag off: still resolves a scope (today, SEC-09)', async (persona) => {
    withFlag('off');
    await expect((await scopeFor(persona))()).resolves.toMatchObject({ role: 'Teacher' });
  });

  it.each([
    ['InactiveRole', 'inactive'],
    ['ExpiredRole', 'expired'],
  ] as const)('%s, enforce: no scope — 403 — and the metric records why', async (persona, reason) => {
    withFlag('enforce');
    await expect((await scopeFor(persona))()).rejects.toBeInstanceOf(ForbiddenException);
    expect(lines.some((l) => l.includes('"RevokedRoleScope":1') && l.includes(`"Reason":"${reason}"`) && l.includes('"Mode":"enforce"'))).toBe(true);
  });

  it('InactiveRole, warn: the scope still resolves; the would-be drop is recorded', async () => {
    withFlag('warn');
    await expect((await scopeFor('InactiveRole'))()).resolves.toMatchObject({ role: 'Teacher' });
    expect(lines.some((l) => l.includes('"RevokedRoleScope":1') && l.includes('"Mode":"warn"'))).toBe(true);
  });

  it('an active role is untouched under enforce', async () => {
    withFlag('enforce');
    await expect((await scopeFor('Principal'))()).resolves.toMatchObject({ type: 'school', role: 'Principal' });
    expect(lines.some((l) => l.includes('RevokedRoleScope'))).toBe(false);
  });
});
