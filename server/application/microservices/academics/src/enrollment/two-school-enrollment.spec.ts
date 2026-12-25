/**
 * A student has one main school at a time. Each school has its own academic
 * years, so the other school's association is found by its dates, not by the
 * year id being enrolled into.
 */
import { ConflictException } from '@nestjs/common';
import { EnrollmentService } from './enrollment.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';

const TENANT = 'tenant-1';
const A = 'school-a';
const B = 'school-b';
const STUDENT = 'student-1';
const ctx = { tenantId: TENANT, userId: 'u-1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;

const YEARS: Record<string, any[]> = {
  [A]: [
    { yearId: 'a-2025', status: 'completed', startDate: '2025-04-14', endDate: '2026-04-13' },
    { yearId: 'a-2026', status: 'active', startDate: '2026-04-14', endDate: '2027-04-13' },
    { yearId: 'a-2027', status: 'planning', startDate: '2027-04-14', endDate: '2028-04-12' },
  ],
  [B]: [{ yearId: 'b-2026', status: 'active', startDate: '2026-04-01', endDate: '2027-03-31' }],
};

const at = (schoolId: string, academicYearId: string, over: Record<string, unknown> = {}) => ({
  schoolId, academicYearId, studentId: STUDENT, status: 'enrolled', entryDate: YEARS[schoolId].find((y) => y.yearId === academicYearId).startDate, primarySchool: true, ...over,
});

function harness(rows: Record<string, unknown>[]) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'edforge-academics-basic',
    getItem: jest.fn().mockResolvedValue(undefined),
    queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, prefix: string) => ({
      items: rows.filter((r) => `ENROLLMENT#${r.academicYearId}`.startsWith(prefix)),
    })),
  };
  const identity = { getAcademicYears: jest.fn(async (schoolId: string) => YEARS[schoolId]), getTenantTimezone: jest.fn().mockResolvedValue('UTC') };
  const identityRows = {
    getAcademicYearEndDate: jest.fn(async (_tenantId: string, schoolId: string, yearId: string) => YEARS[schoolId].find((y) => y.yearId === yearId)?.endDate),
  };
  const service = new EnrollmentService(ddb as any, identity as any, {} as any, {} as any, {} as any, new AcademicAuditService(ddb as any), identityRows as any);
  const enroll = (over: Record<string, unknown> = {}, opts: { leavingSchoolId?: string } = {}) =>
    service.buildEnrollment(
      { studentId: STUDENT, schoolId: B, academicYearId: 'b-2026', gradeLevel: '5', enrollmentDate: '2026-11-01', ...over } as any,
      { studentId: STUDENT, firstName: 'A', lastName: 'B', status: 'active' } as any,
      {} as any, ctx, '2026-11-01T00:00:00.000Z', 'enrollment-1', opts,
    );
  return { service, identity, identityRows, ddb, enroll };
}

const refused = async (attempt: Promise<unknown>) => {
  const error = await attempt.then(() => undefined, (e) => e);
  expect(error).toBeInstanceOf(ConflictException);
  expect(error.getResponse()).toMatchObject({ code: 'ENROLLED_AT_ANOTHER_SCHOOL' });
};

describe('one main school at a time', () => {
  it('refuses a second main enrollment at another school under that school own year', async () => {
    await refused(harness([at(A, 'a-2026')]).enroll());
  });

  it('refuses it while the student is suspended at the other school', async () => {
    await refused(harness([at(A, 'a-2026', { status: 'suspended' })]).enroll());
  });

  it('treats a row with no primary-school mark as the main school', async () => {
    await refused(harness([at(A, 'a-2026', { primarySchool: undefined })]).enroll());
  });

  it('refuses it when the other school year cannot be read', async () => {
    const h = harness([at(A, 'a-2025')]);
    h.identityRows.getAcademicYearEndDate.mockRejectedValue(new Error('throttled'));
    await refused(h.enroll());
    h.identityRows.getAcademicYearEndDate.mockResolvedValue(undefined);
    await refused(h.enroll());
  });

  it('allows an ended year for a caller with no role at the other school', async () => {
    const h = harness([at(A, 'a-2025')]);
    h.identity.getAcademicYears.mockImplementation(async (schoolId: string) => {
      if (schoolId === A) throw new Error('forbidden');
      return YEARS[schoolId];
    });
    await h.enroll();
    expect(h.identityRows.getAcademicYearEndDate).toHaveBeenCalledWith(TENANT, A, 'a-2025');
  });

  it('allows a student who withdrew or transferred out', async () => {
    await harness([at(A, 'a-2026', { status: 'withdrawn' })]).enroll();
    await harness([at(A, 'a-2026', { status: 'transferred' })]).enroll();
  });

  it('allows the transfer that is leaving the other school', async () => {
    await harness([at(A, 'a-2026')]).enroll({}, { leavingSchoolId: A });
  });

  it('allows it when the other school year ended before the start date, though never closed', async () => {
    await harness([at(A, 'a-2025')]).enroll();
  });

  it('allows it when the other school place starts after this year ends', async () => {
    await harness([at(A, 'a-2027')]).enroll();
  });

  it('allows the next year at the same school', async () => {
    await harness([at(B, 'b-2026')]).enroll();
  });

  it('allows a second enrollment that is not the main school, either way round', async () => {
    await harness([at(A, 'a-2026')]).enroll({ primarySchool: false });
    await harness([at(A, 'a-2026', { primarySchool: false })]).enroll();
  });

  it('refuses an imported row too', async () => {
    const h = harness([at(A, 'a-2026')]);
    await refused(h.service.createEnrollmentForImport({
      studentId: STUDENT, studentName: 'A B', schoolId: B, gradeLevel: '5',
      year: YEARS[B][0], sharedClient: {} as any, context: ctx,
    }));
  });
});
