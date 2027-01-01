/** Every guardian write refuses a student's login before anything is stored. */
import { Logger } from '@nestjs/common';
import { ContactsService } from './contacts/contacts.service';
import { StudentsService } from './students.service';

const ctx = { tenantId: 't1', userId: 'admin', jwtToken: 'j', role: 'TenantAdmin', username: 'admin' } as never;
const G = '11111111-1111-4111-8111-111111111111';
const S = '22222222-2222-4222-8222-222222222222';
const kid = { userId: 'kid-user', accountStatus: 'active', studentLogin: true };
const guardian = { guardianId: G, relationship: 'mother', firstName: 'G', lastName: 'One', email: 'kid@example.test', isPrimary: true, canPickup: true, hasPortalAccess: false };

function students(lookup: unknown, stored: Record<string, unknown> | null = null) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({ send: jest.fn() }),
    getItem: jest.fn().mockResolvedValue(stored),
    query: jest.fn().mockResolvedValue({ items: [] }),
    queryGSI: jest.fn().mockResolvedValue({ items: [] }),
    getSystemClient: () => ({}),
    getTableName: () => 'tbl',
    putItem: jest.fn(),
    updateItem: jest.fn(),
    transactWrite: jest.fn(),
  };
  const identity = {
    getSchool: jest.fn().mockResolvedValue({ schoolId: 'school-1', schoolCode: 'WHS' }),
    userExistsInTenant: jest.fn().mockResolvedValue(true),
    lookupSchoolUser: jest.fn().mockResolvedValue(lookup),
  };
  const svc = new (StudentsService as any)(ddb, {}, identity, { generateStudentUniqueId: jest.fn().mockResolvedValue('WHS-1') }, { invalidateScope: jest.fn() }, {}, {});
  svc.findByEmisStudentId = jest.fn().mockResolvedValue(null);
  return { svc, ddb };
}

const record = (over: Record<string, unknown> = {}) => ({ studentId: S, primarySchoolId: 'school-1', version: 1, guardians: [{ ...guardian, email: 'mum@example.test' }], ...over });
const refused = async (p: Promise<unknown>) => {
  const err = (await p.catch((e: unknown) => e)) as { getResponse?: () => unknown };
  expect(err.getResponse?.()).toMatchObject({ code: 'EMAIL_IS_STUDENT_LOGIN' });
};

describe('a student’s login email on a guardian write', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error', 'debug'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => { jest.restoreAllMocks(); delete process.env.CORE_FLAGS_JSON; });

  it('registration stores nothing', async () => {
    const { svc, ddb } = students(kid);
    await refused(svc.createStudent({ schoolId: 'school-1', firstName: 'Test', lastName: 'Student', dateOfBirth: '2015-01-01', gender: 'male', currentGradeLevel: '1', guardians: [guardian] }, ctx));
    expect(ddb.transactWrite).not.toHaveBeenCalled();
    expect(ddb.putItem).not.toHaveBeenCalled();
  });

  it('a link to the student’s own login is refused without asking identity', async () => {
    const { svc, ddb } = students(null, record({ portalUserId: 'kid-user' }));
    await refused(svc.linkGuardianToUser(S, 'kid-user', G, 'mum@example.test', ctx));
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('a link by a student’s login email is refused', async () => {
    const { svc, ddb } = students(kid, record());
    await refused(svc.linkGuardianToUser(S, 'kid-user', G, 'kid@example.test', ctx));
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('a shared contact edit stores nothing', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadSharedContacts: 'on' } });
    const row = record({ guardians: [{ ...guardian, email: undefined, contactUniqueId: 'c1' }] });
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      batchGetItems: jest.fn().mockResolvedValue([row]),
      getTableName: () => 'tbl',
      getItem: jest.fn().mockResolvedValue(undefined),
      query: jest.fn().mockResolvedValue({ items: [] }),
      queryGSI: jest.fn().mockResolvedValue({ items: [] }),
    };
    const audit = { commit: jest.fn() };
    const svc = new ContactsService(
      ddb as never, { resolveScope: jest.fn().mockResolvedValue({ type: 'school' }) } as never, audit as never,
      { roster: jest.fn().mockResolvedValue([row]) } as never, { lookupSchoolUser: jest.fn().mockResolvedValue(kid) } as never,
    );
    await refused(svc.update('school-1', 'c1', { email: 'kid@example.test' }, ctx));
    expect(audit.commit).not.toHaveBeenCalled();
  });
});
