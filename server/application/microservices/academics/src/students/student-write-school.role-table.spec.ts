/**
 * CORE-3.B01 (XM-01): student writes bound to the school PermissionGuard
 * authorised. Real guard chain over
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
/** The same chain with this guard passing everything. */
const withoutGuard = () =>
  createAccessHarness({
    service: 'academics',
    guards: new Map([[StudentWriteSchoolGuard, () => ({ canActivate: async () => true })]]),
  });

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

describe('student write school binding (CORE-3.B01)', () => {
  it.each([
    ['PATCH /academics/students/:id', updateOther],
    ['PATCH /academics/students/:id/descriptors', descriptorsOther],
    ['DELETE /academics/students/:id', deleteOther],
  ])('%s: no non-admin writes another school\'s student; TenantAdmin still can', async (_n, route) => {
    const out = await roleTable(harness(), route, noop);
    for (const p of PERSONAS) expect([p, out[p]]).toEqual([p, p === 'TenantAdmin' ? 'allow' : 403]);
  });

  it('editing a student of the guard school is decided as without this guard', async () => {
    expect(await roleTable(harness(), updateHere, noop)).toEqual(await roleTable(withoutGuard(), updateHere, noop));
  });

  it('the refusal for another school\'s student carries STUDENT_OTHER_SCHOOL', async () => {
    const h = harness();
    expect(await h.call(await h.persona('Principal'), updateOther, noop)).toEqual({ allowed: false, status: 403, code: 'STUDENT_OTHER_SCHOOL' });
  });

  it('create with ?schoolId and a different body.schoolId is 400 SCHOOL_MISMATCH', async () => {
    expect(await createMismatched(await harness().persona('Principal'))).toBe('SCHOOL_MISMATCH');
  });
});
