/**
 * CORE-5.B13 (POL-08, recommended default A — needs sign-off) — who may have
 * a guardian's portal account provisioned when the job runs. With the
 * `principalPortalGrant` flag off: TenantAdmin only, as today's
 * `POST /users/parent-accounts`. On: also an active, unexpired Principal of
 * the school. Every other role-table row is refused either way. The same
 * `jobActorAllowed` + `guardianProvisionRoles` gate runs in the academics
 * worker and the identity jobs function.
 */
import { guardianProvisionRoles, jobActorAllowed } from '@app/common-utils';
import { createAccessHarness, PERSONAS, SCHOOL, TENANT, type Persona } from '../../../../test/access-harness';

async function gate(flagOn: boolean): Promise<Record<Persona, boolean>> {
  if (flagOn) process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { principalPortalGrant: 'on' }, identity: { principalPortalGrant: 'on' } });
  const h = createAccessHarness({ service: 'academics' });
  const out = {} as Record<Persona, boolean>;
  for (const p of PERSONAS) {
    const user = await h.persona(p);
    const read = async (tenantId: string, key: string) =>
      key === `USER#${user.userId}` ? { globalRole: user.globalRole, status: 'active' } : (h.table.rows.get(`${tenantId}|${key}`) as Record<string, unknown> | undefined);
    const allowedHere = await jobActorAllowed(read, { tenantId: TENANT, actorUserId: user.userId }, { schoolId: SCHOOL, roles: await guardianProvisionRoles('academics') });
    const allowedIdentity = await jobActorAllowed(read, { tenantId: TENANT, actorUserId: user.userId }, { schoolId: SCHOOL, roles: await guardianProvisionRoles('identity') });
    expect([p, allowedIdentity]).toEqual([p, allowedHere]);
    out[p] = allowedHere;
  }
  return out;
}

describe('guardian portal provisioning — who may grant (CORE-5.B13)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('flag off: TenantAdmin only', async () => {
    expect(await gate(false)).toEqual(Object.fromEntries(PERSONAS.map((p) => [p, p === 'TenantAdmin'])));
  });

  it('flag on: TenantAdmin and the school\'s Principal; VicePrincipal, staff, family and the inactive, expired and other-school rows refused', async () => {
    expect(await gate(true)).toEqual(Object.fromEntries(PERSONAS.map((p) => [p, p === 'TenantAdmin' || p === 'Principal'])));
  });
});
