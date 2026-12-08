/** #1628 R4B-12: POST /users/:id/roles/permissions/check with `anySchool` and no schoolId. */
import { createAccessHarness } from '../../../../test/access-harness';
import { RolesController } from './roles.controller';

const req = { headers: { authorization: 'Bearer user-jwt' } };

async function setup() {
  const h = createAccessHarness({ service: 'identity', includeClassGuards: true });
  return { h, controller: new RolesController(h.roles) };
}

describe('permission check across schools (R4B-12)', () => {
  it('allows a Teacher or Principal who holds the permission at any school', async () => {
    const { h, controller } = await setup();
    for (const role of ['Teacher', 'Principal'] as const) {
      const caller = await h.persona(role);
      await expect(
        controller.checkPermission({ resource: 'exams', action: 'view', anySchool: true } as never, caller as never, req as never),
      ).resolves.toEqual({ allowed: true });
    }
  });

  it('denies a caller with no active school role', async () => {
    const { h, controller } = await setup();
    await h.user('no-roles', []);
    const out = await controller.checkPermission(
      { resource: 'exams', action: 'view', anySchool: true } as never,
      { userId: 'no-roles', tenantId: (await h.persona('Teacher')).tenantId, globalRole: 'TenantUser' } as never,
      req as never,
    );
    expect(out.allowed).toBe(false);
  });

  it('without anySchool, a missing schoolId is still denied', async () => {
    const { h, controller } = await setup();
    const teacher = await h.persona('Teacher');
    const out = await controller.checkPermission({ resource: 'exams', action: 'view' } as never, teacher as never, req as never);
    expect(out.allowed).toBe(false);
  });

  it('a schoolId keeps the per-school check even when anySchool is sent', async () => {
    const { h, controller } = await setup();
    const teacher = await h.persona('Teacher');
    const out = await controller.checkPermission(
      { resource: 'exams', action: 'view', schoolId: 'some-other-school', anySchool: true } as never, teacher as never, req as never,
    );
    expect(out.allowed).toBe(false);
  });
});
