/**
 * CORE-3.B01 (XM-01): student writes bound to the school PermissionGuard
 * authorised, under flag `studentWriteSchoolBinding`. Real guard chain over
 * identity's real role logic; the student row is read from a stub table.
 */
import { createAccessHarness, OTHER_SCHOOL, PERSONAS, roleTable, SCHOOL } from '../../../../test/access-harness';
import { StudentsController } from './students.controller';
import { StudentWriteSchoolGuard } from './student-write-school.guard';

const STUDENT_AT_OTHER = 'cccccccc-0000-4000-8000-0000000000b2';
const STUDENT_HERE = 'cccccccc-0000-4000-8000-0000000000a1';
const noop = async () => undefined;

const ddb = {
  getClient: async () => ({}),
  getItem: async (_c: unknown, _t: string, key: string) =>
    key === `STUDENT#${STUDENT_AT_OTHER}` ? { primarySchoolId: OTHER_SCHOOL } : key === `STUDENT#${STUDENT_HERE}` ? { primarySchoolId: SCHOOL } : null,
};
const harness = () =>
  createAccessHarness({
    service: 'academics',
    guards: new Map([[StudentWriteSchoolGuard, () => new StudentWriteSchoolGuard(ddb as never)]]),
  });
const withFlag = (mode?: string) => {
  if (mode === undefined) delete process.env.CORE_FLAGS_JSON;
  else process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { studentWriteSchoolBinding: mode } });
};

const updateOther = { controller: StudentsController, handler: StudentsController.prototype.updateStudent, params: { id: STUDENT_AT_OTHER }, query: { schoolId: SCHOOL } };
const updateHere = { controller: StudentsController, handler: StudentsController.prototype.updateStudent, params: { id: STUDENT_HERE }, query: { schoolId: SCHOOL } };
const deleteOther = { controller: StudentsController, handler: StudentsController.prototype.deleteStudent, params: { id: STUDENT_AT_OTHER }, query: { schoolId: SCHOOL } };
const descriptorsOther = { controller: StudentsController, handler: StudentsController.prototype.updateStudentDescriptors, params: { id: STUDENT_AT_OTHER }, query: { schoolId: SCHOOL } };

/**
 * createStudent with ?schoolId=SCHOOL but body.schoolId=OTHER_SCHOOL. The
 * harness sends an empty body, so this drives the guard with the body itself.
 */
async function createMismatched(user: { userId: string; tenantId: string; globalRole: string }) {
  const req = { user, params: {}, query: { schoolId: SCHOOL }, body: { schoolId: OTHER_SCHOOL }, headers: {} };
  try {
    await new StudentWriteSchoolGuard(ddb as never).canActivate({ switchToHttp: () => ({ getRequest: () => req }) } as never);
    return 'allow';
  } catch (e) {
    return (e as { getResponse(): { code?: string } }).getResponse().code;
  }
}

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

describe('student write school binding (CORE-3.B01)', () => {
  it.each([undefined, 'off', 'warn'])('flag %s: a school-A Principal edits a school-B student (today, XM-01)', async (mode) => {
    withFlag(mode);
    const out = await roleTable(harness(), updateOther, noop, ['Principal']);
    expect(out.Principal).toBe('allow');
    if (mode === 'warn') expect(lines.some((l) => l.includes('"SchoolBindingViolation":1') && l.includes('"Kind":"STUDENT_OTHER_SCHOOL"'))).toBe(true);
  });

  it.each([
    ['PATCH /academics/students/:id', updateOther],
    ['PATCH /academics/students/:id/descriptors', descriptorsOther],
    ['DELETE /academics/students/:id', deleteOther],
  ])('%s, enforce: no non-admin writes another school\'s student; TenantAdmin still can', async (_n, route) => {
    withFlag('enforce');
    const out = await roleTable(harness(), route, noop);
    for (const p of PERSONAS) expect([p, out[p]]).toEqual([p, p === 'TenantAdmin' ? 'allow' : 403]);
  });

  it('enforce: editing a student of the guard school is unchanged', async () => {
    withFlag('off');
    const today = await roleTable(harness(), updateHere, noop);
    withFlag('enforce');
    expect(await roleTable(harness(), updateHere, noop)).toEqual(today);
  });

  it('enforce: the refusal for another school\'s student carries STUDENT_OTHER_SCHOOL', async () => {
    withFlag('enforce');
    const h = harness();
    expect(await h.call(await h.persona('Principal'), updateOther, noop)).toEqual({ allowed: false, status: 403, code: 'STUDENT_OTHER_SCHOOL' });
  });

  it('enforce: create with ?schoolId and a different body.schoolId is 400 SCHOOL_MISMATCH; off allows it', async () => {
    const principal = await harness().persona('Principal');
    withFlag('enforce');
    expect(await createMismatched(principal)).toBe('SCHOOL_MISMATCH');
    withFlag('off');
    expect(await createMismatched(principal)).toBe('allow');
  });
});
