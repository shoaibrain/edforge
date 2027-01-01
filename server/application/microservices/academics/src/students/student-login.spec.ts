/**
 * CORE-11.B06 (GP-10, POL-06) — a student login exists only when someone asks
 * for one: an email entered at registration creates no login;
 * `POST /academics/students/:id/account` creates it, once.
 */
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { createAccessHarness, OTHER_SCHOOL, PERSONAS, roleTable, SCHOOL } from '../../../../test/access-harness';
import { StudentsService } from './students.service';
import { StudentsController } from './students.controller';
import { StudentWriteSchoolGuard } from './student-write-school.guard';
import { studentEntityToDto } from '../common/mappers/student.mapper';

const T = 'tenant-1';
const S = '11111111-1111-4111-8111-111111111111';
const ctx = { tenantId: T, userId: 'admin', jwtToken: 'j', role: 'TenantAdmin' } as never;
const student = { tenantId: T, studentId: S, primarySchoolId: 'school-1', firstName: 'Asha', lastName: 'Rai', email: 'asha@example.test' };

function build(stored: Record<string, unknown> | null = student, account: unknown = { userId: 'student-user' }) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(stored),
    updateItem: jest.fn().mockResolvedValue({}),
  };
  const identityClient = { createStudentAccount: jest.fn().mockResolvedValue(account) };
  const svc = Object.create(StudentsService.prototype) as StudentsService;
  Object.assign(svc, { dynamoDBClient: ddb, identityClient, logger: { log: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() } });
  return { svc, ddb, identityClient };
}

describe('explicit student login (CORE-11.B06)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('creates the login for the student\'s contact email and records it, only if none was set meanwhile', async () => {
    const { svc, ddb, identityClient } = build();
    await expect(svc.createStudentLogin(S, {}, ctx)).resolves.toEqual({ studentId: S, loginStatus: 'invited' });
    expect(identityClient.createStudentAccount.mock.calls[0][0]).toEqual({ email: 'asha@example.test', firstName: 'Asha', lastName: 'Rai', schoolId: 'school-1', studentId: S });
    expect(ddb.updateItem.mock.calls[0][4]).toMatchObject({ ':portalUserId': 'student-user' });
    expect(ddb.updateItem.mock.calls[0][5]).toBe('attribute_exists(entityKey) AND attribute_not_exists(portalUserId)');
  });

  it('uses the email given in the request over the contact email', async () => {
    const { svc, identityClient } = build();
    await svc.createStudentLogin(S, { email: 'asha.school@example.test' }, ctx);
    expect(identityClient.createStudentAccount.mock.calls[0][0].email).toBe('asha.school@example.test');
  });

  it('a student with a login is 409 STUDENT_LOGIN_EXISTS, and identity is not asked', async () => {
    const { svc, identityClient } = build({ ...student, portalUserId: 'existing' });
    const err = await svc.createStudentLogin(S, {}, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'STUDENT_LOGIN_EXISTS' });
    expect(identityClient.createStudentAccount).not.toHaveBeenCalled();
  });

  it('a login set by a racing request is 409 STUDENT_LOGIN_EXISTS', async () => {
    const { svc, ddb } = build();
    ddb.updateItem.mockRejectedValueOnce(Object.assign(new Error('ccf'), { name: 'ConditionalCheckFailedException' }));
    expect((await svc.createStudentLogin(S, {}, ctx).catch((e) => e)).getResponse()).toMatchObject({ code: 'STUDENT_LOGIN_EXISTS' });
  });

  it('no email anywhere is 400; an email identity already holds is 409; an unknown student is 404', async () => {
    await expect(build({ ...student, email: undefined }).svc.createStudentLogin(S, {}, ctx)).rejects.toBeInstanceOf(BadRequestException);
    expect((await build(student, null).svc.createStudentLogin(S, {}, ctx).catch((e) => e)).getResponse()).toMatchObject({ code: 'STUDENT_ACCOUNT_CONFLICT' });
    await expect(build(null).svc.createStudentLogin(S, {}, ctx)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('a response says whether the student has a login, never which account', () => {
    expect(studentEntityToDto({ ...student, portalUserId: 'student-user' } as never)).toMatchObject({ hasLogin: true });
    expect(studentEntityToDto(student as never)).toMatchObject({ hasLogin: false });
    expect(JSON.stringify(studentEntityToDto({ ...student, portalUserId: 'student-user' } as never))).not.toContain('student-user');
  });

  it.each([undefined, 'off', 'on'])('registration with an email creates no login (studentLoginExplicit %s)', async (mode) => {
    if (mode) process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { studentLoginExplicit: mode } });
    const identityClient = { createStudentAccount: jest.fn(), createParentAccount: jest.fn() };
    const ddb = { getClient: jest.fn().mockResolvedValue({}), updateItem: jest.fn() };
    const events = { publishStudentCreated: jest.fn().mockResolvedValue(undefined) };
    const svc = Object.create(StudentsService.prototype) as StudentsService;
    Object.assign(svc, { dynamoDBClient: ddb, identityClient, eventsService: events, logger: { log: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() } });
    await svc.afterStudentCreated(
      student as never, [], undefined,
      { schoolId: 'school-1', firstName: 'Asha', lastName: 'Rai', contactInfo: { email: 'asha@example.test' } } as never, ctx,
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(identityClient.createStudentAccount).not.toHaveBeenCalled();
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });
});

describe('student login role table (CORE-11.B06)', () => {
  const HERE = 'cccccccc-0000-4000-8000-0000000000a1';
  const OTHER = 'cccccccc-0000-4000-8000-0000000000b2';
  const ddb = {
    getClient: async () => ({}),
    getItem: async (_c: unknown, _t: string, key: string) =>
      key === `STUDENT#${OTHER}` ? { primarySchoolId: OTHER_SCHOOL } : key === `STUDENT#${HERE}` ? { primarySchoolId: SCHOOL } : null,
  };
  const harness = () => createAccessHarness({ service: 'academics', guards: new Map([[StudentWriteSchoolGuard, () => new StudentWriteSchoolGuard(ddb as never)]]) });
  const route = (id: string, handler: unknown) => ({ controller: StudentsController, handler: handler as never, params: { id }, query: { schoolId: SCHOOL } });

  it('decided exactly as a student edit; Parent, Student and no role are refused', async () => {
    const login = await roleTable(harness(), route(HERE, StudentsController.prototype.createStudentLogin), async () => undefined);
    const edit = await roleTable(harness(), route(HERE, StudentsController.prototype.updateStudent), async () => undefined);
    expect(login).toEqual(edit);
    expect([login.Parent, login.Student, login.NoRole]).toEqual([403, 403, 403]);
  });

  it('another school\'s student: every non-admin row 403', async () => {
    const out = await roleTable(harness(), route(OTHER, StudentsController.prototype.createStudentLogin), async () => undefined);
    for (const p of PERSONAS) expect([p, out[p]]).toEqual([p, p === 'TenantAdmin' ? 'allow' : 403]);
  });
});
