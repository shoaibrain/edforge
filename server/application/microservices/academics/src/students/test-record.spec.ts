/**
 * ACAD-5.B07 (#1258.5, POL-A6) — test-record marker: refusals, the no-op,
 * the enrolled-count exclusion and the role table. The transaction is proven
 * over DynamoDB Local (test-record.integration.spec.ts).
 */
import { studentTestRecordSchema } from '@aibrains/shared-types';
import { createAccessHarness, PERSONAS, roleTable, SCHOOL } from '../../../../test/access-harness';
import { StudentsController } from './students.controller';
import { StudentsService } from './students.service';
import { StudentWriteSchoolGuard } from './student-write-school.guard';
import { summariseEnrollments } from '../enrollment/enrollment-counts';

const S = 'aaaaaaaa-0000-4000-8000-000000000001';
const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'User' } as any;

describe('studentTestRecordSchema', () => {
  it('needs the school and the marker; the reason is optional', () => {
    expect(studentTestRecordSchema.safeParse({ schoolId: SCHOOL, isTestRecord: true }).success).toBe(true);
    expect(studentTestRecordSchema.safeParse({ schoolId: SCHOOL }).success).toBe(false);
  });
});

describe('summariseEnrollments leaves test records out (CORE-12.B01 definition)', () => {
  it('a marked association is not counted in any bucket', () => {
    const e = (over: Record<string, unknown>) => ({ status: 'enrolled', gradeLevel: '5', enrollmentDate: '2026-01-01', ...over }) as never;
    const counts = summariseEnrollments([e({}), e({ isTestRecord: true }), e({ status: 'withdrawn', isTestRecord: true })]);
    expect(counts.totalEnrolled).toBe(1);
    expect(counts.byStatus.withdrawn).toBe(0);
    expect(counts.byGradeLevel['5']).toBe(1);
  });
});

describe('StudentsService.setTestRecord refusals', () => {
  const env = process.env.CORE_FLAGS_JSON;
  afterEach(() => { if (env === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = env; });
  function build(student: any, scope: any = { type: 'school' }) {
    const ddb: any = { getClient: jest.fn().mockResolvedValue({}), getItem: jest.fn().mockResolvedValue(student), queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }), getTableName: () => 'tbl' };
    const audit: any = { commit: jest.fn().mockResolvedValue('committed') };
    const svc = new (StudentsService as any)(ddb, {}, {}, {}, { resolveScope: jest.fn().mockResolvedValue(scope) }, {}, {}, {}, {}, audit) as StudentsService;
    return { svc, audit };
  }
  const student = { studentId: S, primarySchoolId: SCHOOL, firstName: 'Zz', lastName: 'Test', status: 'active', version: 1, createdAt: 'x', updatedAt: 'x' };
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code);

  it('marking while off is TEST_RECORDS_DISABLED; a section scope or another school is refused', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadTestRecords: 'off' } });
    expect(await code(build(student).svc.setTestRecord(S, { schoolId: SCHOOL, isTestRecord: true }, ctx))).toBe('TEST_RECORDS_DISABLED');
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadTestRecords: 'enforce' } });
    expect(await code(build(student, { type: 'section' }).svc.setTestRecord(S, { schoolId: SCHOOL, isTestRecord: true }, ctx))).toBe('TEST_RECORD_SCHOOL_ONLY');
    expect(await code(build({ ...student, primarySchoolId: 'other' }).svc.setTestRecord(S, { schoolId: SCHOOL, isTestRecord: true }, ctx))).toBe('STUDENT_NOT_FOUND');
  });

  it('setting the marker it already has writes nothing', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadTestRecords: 'enforce' } });
    const { svc, audit } = build({ ...student, isTestRecord: true });
    await expect(svc.setTestRecord(S, { schoolId: SCHOOL, isTestRecord: true }, ctx)).resolves.toMatchObject({ isTestRecord: true });
    expect(audit.commit).not.toHaveBeenCalled();
  });
});

describe('PUT /academics/students/:id/test-record role table', () => {
  it('requires students:delete, a school leader: TenantAdmin and Principal', async () => {
    const guards = new Map<any, any>([[StudentWriteSchoolGuard, () => ({ canActivate: async () => true })]]);
    const out = await roleTable(createAccessHarness({ service: 'academics', guards }), {
      controller: StudentsController, handler: StudentsController.prototype.setTestRecord, params: { id: S }, body: { schoolId: SCHOOL, isTestRecord: true },
    }, async () => undefined);
    expect(PERSONAS.filter((p) => out[p] === 'allow').sort()).toEqual(['Principal', 'TenantAdmin']);
  });
});
