/**
 * CORE-1.B08 (SEC-07): reading another user's role rows (the roleReadScope
 * flag was removed in CORE-2.B99). Self and TenantAdmin read everything; an active Principal
 * or VicePrincipal reads the target's rows at the schools they lead; everyone
 * else is refused for other users. The academics and finance role lookups
 * (always the caller's own id) keep working.
 */
import { createAccessHarness, OTHER_SCHOOL, PERSONAS, roleTable, SCHOOL, TENANT, type Persona } from '../../../../test/access-harness';
import { RolesController } from './roles.controller';
import { IdentityClientService as AcademicsIdentityClient } from '../../../academics/src/common/services/identity-client.service';
import { IdentityClientService as FinanceIdentityClient } from '../../../finance/src/common/services/identity-client.service';

const TARGET = 'target-user';

async function setup() {
  const h = createAccessHarness({ service: 'identity', includeClassGuards: true });
  await h.user(TARGET, [[SCHOOL, 'Teacher'], [OTHER_SCHOOL, 'Teacher']]);
  h.table.rows.set(`${TENANT}|USER#${TARGET}`, { tenantId: TENANT, entityKey: `USER#${TARGET}`, userId: TARGET, globalRole: 'TenantUser' });
  return { h, controller: new RolesController(h.roles) };
}

const req = { headers: { authorization: 'Bearer user-jwt' } };

describe('GET /users/:id/roles role table (CORE-1.B08)', () => {
  it('TenantAdmin reads all; Principal and VicePrincipal read only their school; everyone else 403', async () => {
    const { h, controller } = await setup();
    const counts: Partial<Record<Persona, number>> = {};
    const out = await roleTable(
      h,
      { controller: RolesController, handler: RolesController.prototype.getUserRoles, params: { id: TARGET } },
      async (tenant) => {
        const persona = PERSONAS.find((p) => tenant.userId === `persona-${p.toLowerCase()}`)!;
        counts[persona] = (await controller.getUserRoles(TARGET, tenant as never, req as never)).schoolRoles.length;
      },
    );
    expect(out).toEqual(
      Object.fromEntries(PERSONAS.map((p) => [p, ['TenantAdmin', 'Principal', 'VicePrincipal'].includes(p) ? 'allow' : 403])),
    );
    expect(counts).toEqual({ TenantAdmin: 2, Principal: 1, VicePrincipal: 1 });
  });

  it('anyone reads their own rows', async () => {
    const { h, controller } = await setup();
    const teacher = await h.persona('Teacher');
    h.table.rows.set(`${TENANT}|USER#${teacher.userId}`, { tenantId: TENANT, entityKey: `USER#${teacher.userId}`, userId: teacher.userId, globalRole: 'TenantUser' });
    const own = await controller.getUserRoles(teacher.userId, teacher as never, req as never);
    expect(own.schoolRoles.map((r) => r.role)).toEqual(['Teacher']);
  });

  it('the refusal carries ROLE_READ_FORBIDDEN', async () => {
    const { h } = await setup();
    const res = await h.call(
      await h.persona('Parent'),
      { controller: RolesController, handler: RolesController.prototype.getUserRoles, params: { id: TARGET } },
      async (tenant) => new RolesController(h.roles).getUserRoles(TARGET, tenant as never, req as never),
    );
    expect(res).toEqual({ allowed: false, status: 403, code: 'ROLE_READ_FORBIDDEN' });
  });
});

describe('GET /users/:id/roles/:schoolId role table (CORE-1.B08)', () => {
  it('TenantAdmin, and the school\'s Principal/VicePrincipal; others 403 (the school\'s Teacher included)', async () => {
    const { h, controller } = await setup();
    const out = await roleTable(
      h,
      { controller: RolesController, handler: RolesController.prototype.getRole, params: { id: TARGET, schoolId: SCHOOL } },
      async (tenant) => controller.getRole(TARGET, SCHOOL, tenant as never, req as never),
    );
    expect(out).toEqual(
      Object.fromEntries(PERSONAS.map((p) => [p, ['TenantAdmin', 'Principal', 'VicePrincipal'].includes(p) ? 'allow' : 403])),
    );
  });

  it('a Principal of one school cannot read the target\'s row at another school', async () => {
    const { h, controller } = await setup();
    const principal = await h.persona('Principal');
    await expect(controller.getRole(TARGET, OTHER_SCHOOL, principal as never, req as never)).rejects.toMatchObject({ status: 403 });
  });
});

describe('callers that must keep working (CORE-1.B08)', () => {
  /** Route the services' identity HTTP clients through the real RolesController. */
  function viaController(h: Awaited<ReturnType<typeof setup>>['h']) {
    const controller = new RolesController(h.roles);
    return {
      async get(url: string, _q: unknown, headers: { userId: string; tenantId: string; userRole: string; jwtToken: string }) {
        const m = url.match(/\/users\/([^/]+)\/roles\/([^/]+)$/);
        if (!m) throw new Error(`unrouted GET ${url}`);
        const tenant = { userId: headers.userId, tenantId: headers.tenantId, globalRole: headers.userRole, email: '' };
        try {
          return { data: await controller.getRole(m[1], m[2], tenant as never, { headers: { authorization: `Bearer ${headers.jwtToken}` } } as never) };
        } catch (error) {
          throw Object.assign(error as Error, { response: { status: (error as { status?: number }).status } });
        }
      },
    };
  }

  it.each(['Teacher', 'Accountant'] as const)('%s: academics getUserRole and finance getSchoolRoles still resolve the caller\'s own role', async (persona) => {
    const { h } = await setup();
    const user = await h.persona(persona);
    const http = viaController(h);
    const ctx = { tenantId: TENANT, userId: user.userId, jwtToken: 'user-jwt', userRole: user.globalRole };

    const academics = new AcademicsIdentityClient(http as never);
    jest.spyOn(academics, 'getOwnStaffId').mockResolvedValue({ staffId: undefined, failed: false });
    expect((await academics.getUserRole(user.userId, SCHOOL, ctx as never))?.role).toBe(persona);

    const finance = new FinanceIdentityClient(http as never);
    expect(await finance.getSchoolRoles(user.userId, SCHOOL, { ...ctx, role: user.globalRole } as never)).toEqual([persona]);
  });
});
