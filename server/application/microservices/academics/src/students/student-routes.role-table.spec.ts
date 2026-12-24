/**
 * ACAD-REVIEW-56 — role tables over the 14 personas for the S5/S6 student
 * routes that had none: duplicate candidates, saved import mappings and the
 * generic import job list; and the other-school student cases for merge,
 * test-record (the real StudentWriteSchoolGuard) and a returning admission
 * (the real AdmissionsService, EnrollmentService and DataScopeService).
 */
import { createAccessHarness, OTHER_SCHOOL, PERSONAS, roleTable, SCHOOL, TENANT, type AccessHarness, type Persona } from '../../../../test/access-harness';
import { StudentsController } from './students.controller';
import { ImportMappingsController } from './import-mappings.controller';
import { AdmissionsController } from './admissions.controller';
import { AdmissionsService } from './admissions.service';
import { StudentWriteSchoolGuard } from './student-write-school.guard';
import { EnrollmentService } from '../enrollment/enrollment.service';
import { DataScopeService } from '../common/services/data-scope.service';

const YEAR = '6b9c3d5e-7f80-4192-a3b4-d5e6f7a8b9c0';
const OWN = 'student-own';
const OTHER = 'student-other';
const LEAVER_OTHER = 'leaver-other';

const rows: Array<Record<string, any>> = [
  { tenantId: TENANT, entityKey: `STUDENT#${OWN}`, studentId: OWN, primarySchoolId: SCHOOL, status: 'active', firstName: 'Asha', lastName: 'Rai' },
  { tenantId: TENANT, entityKey: `STUDENT#${OTHER}`, studentId: OTHER, primarySchoolId: OTHER_SCHOOL, status: 'active', firstName: 'Bina', lastName: 'Rai' },
  { tenantId: TENANT, entityKey: `STUDENT#${LEAVER_OTHER}`, studentId: LEAVER_OTHER, primarySchoolId: OTHER_SCHOOL, status: 'withdrawn', firstName: 'Chandra', lastName: 'Rai', currentGradeLevel: '5' },
];
const table = {
  getClient: async () => ({}),
  getTableName: () => 'academics',
  getItem: async (_c: unknown, tenantId: string, entityKey: string) => rows.find((r) => r.tenantId === tenantId && r.entityKey === entityKey) ?? null,
  queryGSI: async () => ({ items: [], hasMore: false }),
};
const withSchoolGuard = () => createAccessHarness({
  service: 'academics',
  guards: new Map([[StudentWriteSchoolGuard, () => new StudentWriteSchoolGuard(table as never)]]),
});
const allowed = (out: Record<Persona, unknown>) => PERSONAS.filter((p) => out[p] === 'allow').sort();
const leaders = ['Principal', 'TenantAdmin'];

/** Each persona's outcome, with the error code of a refusal the handler (not a guard) raised. */
async function withCodes(h: AccessHarness, route: Parameters<typeof roleTable>[1], invoke: Parameters<typeof roleTable>[2]): Promise<Record<Persona, string | number>> {
  const codes = new Map<string, string>();
  const out = await roleTable(h, route, async (tenant, req) => {
    try {
      await invoke(tenant, req);
    } catch (err) {
      codes.set(tenant.userId, (err as { response?: { code?: string } }).response?.code ?? '');
      throw err;
    }
  });
  return Object.fromEntries(PERSONAS.map((p) => [p, codes.get(`persona-${p.toLowerCase()}`) || out[p]])) as Record<Persona, string | number>;
}

describe('S5/S6 student routes: role tables (ACAD-REVIEW-56)', () => {
  it('GET /academics/students/duplicate-candidates needs students:edit: TenantAdmin, Principal and VicePrincipal', async () => {
    const out = await roleTable(createAccessHarness({ service: 'academics' }), {
      controller: StudentsController, handler: StudentsController.prototype.listDuplicateCandidates, query: { schoolId: SCHOOL },
    }, async () => undefined);
    expect(allowed(out)).toEqual(['Principal', 'TenantAdmin', 'VicePrincipal']);
    expect(out.Teacher).toBe(403);
  });

  it.each([
    ['GET', ImportMappingsController.prototype.list, {}],
    ['PUT', ImportMappingsController.prototype.save, { source: 'generic' }],
  ] as const)('%s …/schools/:schoolId/import-mappings needs students:create: TenantAdmin and Principal', async (_m, handler, params) => {
    const out = await roleTable(createAccessHarness({ service: 'academics' }), {
      controller: ImportMappingsController, handler, params: { schoolId: SCHOOL, ...params }, body: { mapping: {} },
    }, async () => undefined);
    expect(allowed(out)).toEqual(leaders);
  });

  it('GET /academics/students/import/jobs needs students:view, as one job\'s read', async () => {
    const list = await roleTable(createAccessHarness({ service: 'academics' }), {
      controller: StudentsController, handler: StudentsController.prototype.listGenericImportJobs, query: { schoolId: SCHOOL },
    }, async () => undefined);
    const one = await roleTable(createAccessHarness({ service: 'academics' }), {
      controller: StudentsController, handler: StudentsController.prototype.getGenericImportJob, params: { jobId: 'j' }, query: { schoolId: SCHOOL },
    }, async () => undefined);
    expect(list).toEqual(one);
    expect(list.OtherSchoolRole).toBe(403);
  });

  it.each([
    ['POST /students/:id/merge', StudentsController.prototype.mergeStudents, { duplicateStudentId: OWN }],
    ['PUT /students/:id/test-record', StudentsController.prototype.setTestRecord, { isTestRecord: true }],
  ] as const)('%s: a student of another school is refused (StudentWriteSchoolGuard, 403) for everyone but TenantAdmin', async (_r, handler, body) => {
    const own = await withCodes(withSchoolGuard(), { controller: StudentsController, handler, params: { id: OWN }, body: { schoolId: SCHOOL, ...body } }, async () => undefined);
    expect(allowed(own)).toEqual(leaders);
    const other = await withCodes(withSchoolGuard(), { controller: StudentsController, handler, params: { id: OTHER }, body: { schoolId: SCHOOL, ...body } }, async () => undefined);
    expect(other).toEqual(Object.fromEntries(PERSONAS.map((p) => [p, p === 'TenantAdmin' ? 'allow' : 403])));
  });

  it('POST …/admissions with reEnrollStudentId of another school\'s leaver is STUDENT_OTHER_SCHOOL for everyone but TenantAdmin', async () => {
    const h = withSchoolGuard();
    const identity: any = { getAcademicYears: async () => [{ yearId: YEAR, status: 'active', startDate: '2026-04-14', endDate: '2027-04-13' }] };
    const dataScope = new DataScopeService(h.identityClient, table as never);
    const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
    const enrollments = new EnrollmentService(table as never, identity, dataScope, { publishEnrollmentCompleted: async () => undefined } as never, {} as never, audit);
    enrollments.financeWebhooks = { send: jest.fn() } as never;
    const admissions = new AdmissionsService(table as never, dataScope, audit, {} as never, enrollments);
    const controller = new AdmissionsController(admissions);
    const body = { reEnrollStudentId: LEAVER_OTHER, enrollment: { gradeLevel: '6', enrollmentType: 'returning', enrollmentDate: '2026-05-01' } };
    const out = await withCodes(h, { controller: AdmissionsController, handler: AdmissionsController.prototype.admit, params: { schoolId: SCHOOL, yearId: YEAR }, body },
      (tenant, req) => controller.admit(SCHOOL, YEAR, body as never, tenant as never, req));
    expect(out).toEqual(Object.fromEntries(PERSONAS.map((p) => [p, p === 'TenantAdmin' ? 'allow' : p === 'Principal' ? 'STUDENT_OTHER_SCHOOL' : 403])));
  });
});
