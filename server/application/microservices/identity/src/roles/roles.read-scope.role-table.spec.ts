/**
 * CORE-1.B08 (SEC-07): reading another user's role rows, under flag
 * `roleReadScope`. Self and TenantAdmin read everything; an active Principal
 * or VicePrincipal reads the target's rows at the schools they lead; everyone
 * else is refused for other users. The academics and finance role lookups
 * (always the caller's own id) keep working under `enforce`.
 */
import { createAccessHarness, OTHER_SCHOOL, PERSONAS, roleTable, SCHOOL, TENANT, type Persona } from '../../../../test/access-harness';
import { RolesController } from './roles.controller';
import { IdentityClientService as AcademicsIdentityClient } from '../../../academics/src/common/services/identity-client.service';
import { IdentityClientService as FinanceIdentityClient } from '../../../finance/src/common/services/identity-client.service';

const TARGET = 'target-user';
const withFlag = (mode?: string) => {
  if (mode === undefined) delete process.env.CORE_FLAGS_JSON;
  else process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { roleReadScope: mode } });
};

async function setup() {
  const h = createAccessHarness({ service: 'identity', includeClassGuards: true });
  await h.user(TARGET, [[SCHOOL, 'Teacher'], [OTHER_SCHOOL, 'Teacher']]);
  h.table.rows.set(`${TENANT}|USER#${TARGET}`, { tenantId: TENANT, entityKey: `USER#${TARGET}`, userId: TARGET, globalRole: 'TenantUser' });
  return { h, controller: new RolesController(h.roles) };
}

const req = { headers: { authorization: 'Bearer user-jwt' } };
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

describe('GET /users/:id/roles role table (CORE-1.B08)', () => {
  it.each([undefined, 'off', 'warn'])('flag %s: every authenticated persona reads the full row set (today)', async (mode) => {
    withFlag(mode);
    const { h, controller } = await setup();
    const counts: Record<string, number> = {};
    await roleTable(
      h,
      { controller: RolesController, handler: RolesController.prototype.getUserRoles, params: { id: TARGET } },
      async (tenant) => {
        counts[tenant.userId] = (await controller.getUserRoles(TARGET, tenant as never, req as never)).schoolRoles.length;
      },
    );
    expect(Object.values(counts).every((n) => n === 2)).toBe(true);
    if (mode === 'warn') expect(lines.some((l) => l.includes('"RoleReadOutOfScope":1') && l.includes('"Mode":"warn"'))).toBe(true);
  });

  it('enforce: TenantAdmin reads all; Principal and VicePrincipal read only their school; everyone else 403', async () => {
    withFlag('enforce');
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

  it('enforce: anyone reads their own rows', async () => {
    withFlag('enforce');
    const { h, controller } = await setup();
    const teacher = await h.persona('Teacher');
    h.table.rows.set(`${TENANT}|USER#${teacher.userId}`, { tenantId: TENANT, entityKey: `USER#${teacher.userId}`, userId: teacher.userId, globalRole: 'TenantUser' });
    const own = await controller.getUserRoles(teacher.userId, teacher as never, req as never);
    expect(own.schoolRoles.map((r) => r.role)).toEqual(['Teacher']);
  });

  it('enforce: the refusal carries ROLE_READ_FORBIDDEN and the metric names the caller role', async () => {
    withFlag('enforce');
    const { h } = await setup();
    const res = await h.call(
      await h.persona('Parent'),
      { controller: RolesController, handler: RolesController.prototype.getUserRoles, params: { id: TARGET } },
      async (tenant) => new RolesController(h.roles).getUserRoles(TARGET, tenant as never, req as never),
    );
    expect(res).toEqual({ allowed: false, status: 403, code: 'ROLE_READ_FORBIDDEN' });
    expect(lines.some((l) => l.includes('"CallerRole":"Parent"') && l.includes('"Mode":"enforce"'))).toBe(true);
  });
});

describe('GET /users/:id/roles/:schoolId role table (CORE-1.B08)', () => {
  it('enforce: TenantAdmin, and the school\'s Principal/VicePrincipal; others 403 (the school\'s Teacher included)', async () => {
    withFlag('enforce');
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

  it('enforce: a Principal of one school cannot read the target\'s row at another school', async () => {
    withFlag('enforce');
    const { h, controller } = await setup();
    const principal = await h.persona('Principal');
    await expect(controller.getRole(TARGET, OTHER_SCHOOL, principal as never, req as never)).rejects.toMatchObject({ status: 403 });
  });
});

describe('callers that must keep working under enforce (CORE-1.B08)', () => {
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
    withFlag('enforce');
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
