/**
 * CORE-5.B11 — POST /academics/students/:id/guardians/:guardianId/repair-link
 * is a student edit bound to the authorised school: decided exactly as
 * PATCH /academics/students/:id for a student of that school, and refused
 * for another school's student (TenantAdmin excepted). The repair itself
 * then needs identity's lookup (TenantAdmin, Principal, VicePrincipal).
 */
import { createAccessHarness, OTHER_SCHOOL, PERSONAS, roleTable, SCHOOL } from '../../../../test/access-harness';
import { StudentsController } from './students.controller';
import { StudentWriteSchoolGuard } from './student-write-school.guard';

const HERE = 'cccccccc-0000-4000-8000-0000000000a1';
const OTHER = 'cccccccc-0000-4000-8000-0000000000b2';
const noop = async () => undefined;
const ddb = {
  getClient: async () => ({}),
  getItem: async (_c: unknown, _t: string, key: string) =>
    key === `STUDENT#${OTHER}` ? { primarySchoolId: OTHER_SCHOOL } : key === `STUDENT#${HERE}` ? { primarySchoolId: SCHOOL } : null,
};
const harness = () => createAccessHarness({ service: 'academics', guards: new Map([[StudentWriteSchoolGuard, () => new StudentWriteSchoolGuard(ddb as never)]]) });
const route = (id: string, handler: unknown) => ({ controller: StudentsController, handler: handler as never, params: { id, guardianId: 'g1' }, query: { schoolId: SCHOOL } });

describe('repair-link role table (CORE-5.B11)', () => {
  it('a student of the school: decided exactly as PATCH /academics/students/:id', async () => {
    const repair = await roleTable(harness(), route(HERE, StudentsController.prototype.repairGuardianLink), noop);
    const edit = await roleTable(harness(), route(HERE, StudentsController.prototype.updateStudent), noop);
    expect(repair).toEqual(edit);
    expect(repair.Parent).toBe(403);
    expect(repair.Student).toBe(403);
    expect(repair.NoRole).toBe(403);
  });

  it('another school\'s student: every non-admin row 403', async () => {
    const out = await roleTable(harness(), route(OTHER, StudentsController.prototype.repairGuardianLink), noop);
    for (const p of PERSONAS) expect([p, out[p]]).toEqual([p, p === 'TenantAdmin' ? 'allow' : 403]);
  });
});
