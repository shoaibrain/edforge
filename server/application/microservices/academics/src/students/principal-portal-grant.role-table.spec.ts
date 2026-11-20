/**
 * CORE-5.B13 (POL-08) — who may have a guardian's portal account provisioned
 * when the job runs: TenantAdmin and an active, unexpired Principal of the
 * school. Every other role-table row is refused. The same `jobActorAllowed` +
 * `GUARDIAN_PROVISION_ROLES` gate runs in the academics worker and the
 * identity jobs function.
 */
import { GUARDIAN_PROVISION_ROLES, jobActorAllowed } from '@app/common-utils';
import { createAccessHarness, PERSONAS, SCHOOL, TENANT, type Persona } from '../../../../test/access-harness';

async function gate(): Promise<Record<Persona, boolean>> {
  const h = createAccessHarness({ service: 'academics' });
  const out = {} as Record<Persona, boolean>;
  for (const p of PERSONAS) {
    const user = await h.persona(p);
    const read = async (tenantId: string, key: string) =>
      key === `USER#${user.userId}` ? { globalRole: user.globalRole, status: 'active' } : (h.table.rows.get(`${tenantId}|${key}`) as Record<string, unknown> | undefined);
    out[p] = await jobActorAllowed(read, { tenantId: TENANT, actorUserId: user.userId }, { schoolId: SCHOOL, roles: GUARDIAN_PROVISION_ROLES });
  }
  return out;
}

describe('guardian portal provisioning — who may grant (CORE-5.B13)', () => {
  it('TenantAdmin and the school\'s Principal; VicePrincipal, staff, family and the inactive, expired and other-school rows refused', async () => {
    expect(await gate()).toEqual(Object.fromEntries(PERSONAS.map((p) => [p, p === 'TenantAdmin' || p === 'Principal'])));
  });
});
