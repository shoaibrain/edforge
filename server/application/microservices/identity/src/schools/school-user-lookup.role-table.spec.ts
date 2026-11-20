/**
 * CORE-5.B10 — GET /schools/:schoolId/users/lookup?email=: TenantAdmin, or an
 * active, unexpired Principal or VicePrincipal at the school; every other
 * role-table row is 403 SCHOOL_USER_LOOKUP_FORBIDDEN. The answer is the user
 * id and account status only, or 404; a bad email is 400.
 */
import { createAccessHarness, OTHER_SCHOOL, PERSONAS, roleTable, SCHOOL, TENANT } from '../../../../test/access-harness';
import { SchoolUsersController } from './school-users.controller';
import { UsersService } from '../users/users.service';

const req = { headers: { authorization: 'Bearer user-jwt' } };
const PARENT_EMAIL = 'parent@example.test';

function setup() {
  const h = createAccessHarness({ service: 'identity', includeClassGuards: true });
  h.table.rows.set(`${TENANT}|USER#parent-1`, {
    tenantId: TENANT, entityKey: 'USER#parent-1', entityType: 'USER', userId: 'parent-1', email: PARENT_EMAIL, status: 'pending',
    firstName: 'Pat', lastName: 'Rai', globalRole: 'TenantUser', gsi1pk: `EMAIL#${PARENT_EMAIL}`, gsi1sk: `TENANT#${TENANT}`,
  });
  const users = new UsersService(h.table as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  jest.spyOn(users as never, 'findUserByEmail' as never).mockImplementation((async (email: string) =>
    (email === PARENT_EMAIL ? h.table.rows.get(`${TENANT}|USER#parent-1`) : null)) as never);
  return { h, controller: new SchoolUsersController(users, h.roles) };
}

describe('GET /schools/:schoolId/users/lookup role table (CORE-5.B10)', () => {
  const route = { controller: SchoolUsersController, handler: SchoolUsersController.prototype.lookupSchoolUser, params: { schoolId: SCHOOL } };

  it('TenantAdmin, and the school\'s active Principal or VicePrincipal; every other row 403', async () => {
    const { h, controller } = setup();
    const out = await roleTable(h, route, async (tenant) => controller.lookupSchoolUser(SCHOOL, tenant as never, req as never, PARENT_EMAIL));
    expect(out).toEqual(Object.fromEntries(PERSONAS.map((p) => [p, ['TenantAdmin', 'Principal', 'VicePrincipal'].includes(p) ? 'allow' : 403])));
  });

  it('the refusal carries SCHOOL_USER_LOOKUP_FORBIDDEN, and a Principal of another school is refused', async () => {
    const { h, controller } = setup();
    const res = await h.call(await h.persona('Teacher'), route, async (tenant) => controller.lookupSchoolUser(SCHOOL, tenant as never, req as never, PARENT_EMAIL));
    expect(res).toEqual({ allowed: false, status: 403, code: 'SCHOOL_USER_LOOKUP_FORBIDDEN' });
    const principal = await h.persona('Principal');
    await expect(controller.lookupSchoolUser(OTHER_SCHOOL, principal as never, req as never, PARENT_EMAIL)).rejects.toMatchObject({ status: 403 });
  });

  it('returns the id and account status only; the email is matched case-insensitively', async () => {
    const { h, controller } = setup();
    const admin = h.tenantAdmin();
    await expect(controller.lookupSchoolUser(SCHOOL, admin as never, req as never, '  Parent@Example.TEST ')).resolves.toEqual({ userId: 'parent-1', accountStatus: 'pending' });
  });

  it('no such user is 404; a missing or malformed email is 400', async () => {
    const { h, controller } = setup();
    const admin = h.tenantAdmin();
    await expect(controller.lookupSchoolUser(SCHOOL, admin as never, req as never, 'nobody@example.test')).rejects.toMatchObject({ status: 404 });
    await expect(controller.lookupSchoolUser(SCHOOL, admin as never, req as never, 'not-an-email')).rejects.toMatchObject({ status: 400 });
    await expect(controller.lookupSchoolUser(SCHOOL, admin as never, req as never, undefined)).rejects.toMatchObject({ status: 400 });
  });
});
