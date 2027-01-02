/**
 * With `inviteRefusesStaffEmail` on, `POST /users` does not make a login for
 * an email that sits on an employed staff record without one.
 */
import { UsersService } from './users.service';

const ctx = { tenantId: 'tenant-1', userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

function check(staff: Array<Record<string, unknown>>) {
  const ddb = { getClient: jest.fn().mockResolvedValue({}), queryGSI: jest.fn().mockResolvedValue({ items: staff }) };
  const svc = Object.assign(Object.create(UsersService.prototype), { dynamoDBClient: ddb }) as UsersService;
  return { run: () => svc.assertNotUnjoinedStaffEmail('Asha@Example.test', ctx), ddb };
}

describe('inviting an email that is on a staff record', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
  const on = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { inviteRefusesStaffEmail: 'on' } }); };

  it('is not checked while the switch is off', async () => {
    const s = check([{ employmentStatus: 'active' }]);
    await expect(s.run()).resolves.toBeUndefined();
    expect(s.ddb.queryGSI).not.toHaveBeenCalled();
  });

  it.each(['active', 'on_leave'])('is refused for an %s staff member without a login, reading one tenant', async (employmentStatus) => {
    on();
    const s = check([{ employmentStatus }]);
    await expect(s.run()).rejects.toMatchObject({ response: { code: 'EMAIL_IS_STAFF_RECORD' } });
    expect(s.ddb.queryGSI.mock.calls[0][6]).toMatchObject({ ':tenantId': 'tenant-1' });
  });

  it.each([
    ['ended', { employmentStatus: 'terminated' }],
    ['already joined', { employmentStatus: 'active', userId: 'u1' }],
  ])('goes through for a staff record that is %s', async (_n, staff) => {
    on();
    await expect(check([staff]).run()).resolves.toBeUndefined();
  });
});
