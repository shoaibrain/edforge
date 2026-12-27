/**
 * CORE-11.B03 (XM-04, POL-05) — after a transfer, a school the student left
 * reads only the historical view: identity and the enrollments it had,
 * enough for its invoices, statements and receipts; no guardian, contact,
 * health or notes. Behind `historicalStudentView`; the current school still
 * reads the full record.
 */
import { NotFoundException } from '@nestjs/common';
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { DataScopeService } from '../common/services/data-scope.service';
import { StudentsService } from './students.service';
import { StudentsController } from './students.controller';

const T = 'tenant-a';
const NOW_AT = 'new-school';
const S = '11111111-1111-4111-8111-111111111111';
const ctx = { tenantId: T, userId: 'user-1', jwtToken: 'jwt', role: 'TenantUser' } as never;
const student = (schoolId = NOW_AT) => ({
  tenantId: T, studentId: S, primarySchoolId: schoolId, firstName: 'Asha', lastName: 'Rai', currentGradeLevel: '6', status: 'active',
  studentNumber: 'R-001', emisStudentId: 'E-1', enrollmentDate: '2025-04-01', dateOfBirth: '2015-01-01', gender: 'female',
  guardians: [{ guardianId: 'g1', relationship: 'mother', firstName: 'Sita', lastName: 'Rai', email: 'sita@example.test', isPrimary: true, hasPortalAccess: false, canPickup: true }],
  medicalInfo: { allergies: ['nuts'] }, notes: 'private', email: 'asha@example.test', createdAt: 't', updatedAt: 't',
});
const enrollments = [
  { tenantId: T, schoolId: SCHOOL, academicYearId: 'ay-2025', gradeLevel: '5', status: 'transferred', entryDate: '2025-04-01', exitWithdrawDate: '2026-08-01' },
  { tenantId: T, schoolId: SCHOOL, academicYearId: 'ay-2024', gradeLevel: '4', status: 'graduated', entryDate: '2024-04-01' },
];

function build(stored = student(), atSchool = enrollments) {
  const ddb = {
    getSystemClient: () => ({}),
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(stored),
    queryGSI: jest.fn().mockResolvedValue({ items: atSchool }),
    query: jest.fn().mockResolvedValue({ items: [] }),
  };
  const dataScopeService = { resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: SCHOOL, role: 'Principal' }), isStudentInScope: jest.fn().mockReturnValue(true) };
  const svc = Object.create(StudentsService.prototype) as StudentsService;
  Object.assign(svc, { dynamoDBClient: ddb, dataScopeService, logger: { debug: jest.fn(), log: jest.fn() } });
  return { svc, ddb };
}

const flagOn = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { historicalStudentView: 'on' } }); };

describe('historical view after a transfer (CORE-11.B03)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('flag on: the school the student left gets identity and its enrollments, nothing else', async () => {
    flagOn();
    const view = await build().svc.getStudent(S, ctx, SCHOOL);
    expect(view).toEqual({
      historical: true, studentId: S, schoolId: NOW_AT, historicalSchoolId: SCHOOL, firstName: 'Asha', lastName: 'Rai', fullName: 'Asha Rai',
      studentNumber: 'R-001', emisStudentId: 'E-1', currentGradeLevel: '6', status: 'active', enrollmentDate: '2025-04-01',
      enrollmentsAtSchool: [
        { academicYearId: 'ay-2024', gradeLevel: '4', status: 'graduated', entryDate: '2024-04-01' },
        { academicYearId: 'ay-2025', gradeLevel: '5', status: 'transferred', entryDate: '2025-04-01', exitWithdrawDate: '2026-08-01' },
      ],
    });
  });

  it('the view keeps every field the finance service reads for old-school invoices', async () => {
    flagOn();
    const view = (await build().svc.getStudent(S, ctx, SCHOOL)) as Record<string, unknown>;
    for (const field of ['studentId', 'schoolId', 'firstName', 'lastName', 'currentGradeLevel', 'studentNumber', 'emisStudentId', 'enrollmentDate']) {
      expect(view).toHaveProperty(field);
    }
  });

  it('flag on: the current school still reads the full record', async () => {
    flagOn();
    const full = (await build(student(SCHOOL)).svc.getStudent(S, ctx, SCHOOL)) as Record<string, unknown>;
    expect(full.historical).toBeUndefined();
    expect(full.guardians).toHaveLength(1);
  });

  it('flag off: the school the student left reads the full record, as before', async () => {
    const full = (await build().svc.getStudent(S, ctx, SCHOOL)) as Record<string, unknown>;
    expect(full.historical).toBeUndefined();
    expect(full.schoolId).toBe(NOW_AT);
  });

  it('a school with no enrollment of the student is 404; the lookup is filtered to this tenant', async () => {
    flagOn();
    const { svc, ddb } = build(student(), []);
    await expect(svc.getStudent(S, ctx, SCHOOL)).rejects.toBeInstanceOf(NotFoundException);
    expect(ddb.queryGSI.mock.calls[0][6]).toEqual({ ':tenantId': T, ':schoolId': SCHOOL });
  });
});

describe('historical view role table (CORE-11.B03)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('at the school the student left: school-wide staff get the historical view; a Teacher, a Parent and a Student get 404; no role is 403', async () => {
    flagOn();
    const h = createAccessHarness({ service: 'academics' });
    const ddb = {
      getClient: async () => ({}),
      getItem: async () => student(),
      queryGSI: async (_c: unknown, index: string, _pk: string, sk: string) => ({ items: index === 'GSI2' && sk === 'ENROLLMENT#' ? enrollments : [] }),
      query: async () => ({ items: [] }),
    };
    const views: Record<string, unknown> = {};
    const route = { controller: StudentsController, handler: StudentsController.prototype.getStudent, params: { id: S }, query: { schoolId: SCHOOL } };
    const out = await roleTable(h, route, async (user) => {
      const svc = Object.create(StudentsService.prototype) as StudentsService;
      Object.assign(svc, { dynamoDBClient: ddb, dataScopeService: new DataScopeService(h.identityClient as never, ddb as never), logger: { debug: jest.fn(), log: jest.fn() } });
      views[user.userId] = await svc.getStudent(S, { tenantId: user.tenantId, userId: user.userId, email: user.email, role: user.globalRole, jwtToken: 'user-jwt' } as never, SCHOOL);
    });
    expect(out).toMatchObject({ TenantAdmin: 'allow', Principal: 'allow', Staff: 'allow', Teacher: 404, Parent: 404, Student: 404, NoRole: 403 });
    for (const view of Object.values(views)) expect(view).toMatchObject({ historical: true, historicalSchoolId: SCHOOL });
  });
});
