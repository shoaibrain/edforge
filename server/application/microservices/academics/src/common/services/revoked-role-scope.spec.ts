/**
 * CORE-2.B08 (SEC-09): a deactivated or expired school role must not produce a
 * data scope. Real academics IdentityClientService + DataScopeService over
 * identity's real role rows (access harness).
 */
import { ForbiddenException } from '@nestjs/common';
import { createAccessHarness, SCHOOL, TENANT } from '../../../../../test/access-harness';
import { DataScopeService } from './data-scope.service';

async function scopeFor(persona: 'InactiveRole' | 'ExpiredRole' | 'Principal') {
  const h = createAccessHarness({ service: 'academics' });
  const user = await h.persona(persona);
  const dataScope = new DataScopeService(h.identityClient, {} as never);
  const ctx = { tenantId: TENANT, userId: user.userId, email: '', role: user.globalRole, jwtToken: 'user-jwt' };
  return () => dataScope.resolveScope(user.userId, SCHOOL, ctx);
}

describe('revoked roles and data scope (CORE-2.B08)', () => {
  it.each(['InactiveRole', 'ExpiredRole'] as const)('%s: no scope — 403', async (persona) => {
    await expect((await scopeFor(persona))()).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('an active role is untouched', async () => {
    await expect((await scopeFor('Principal'))()).resolves.toMatchObject({ type: 'school', role: 'Principal' });
  });
});
