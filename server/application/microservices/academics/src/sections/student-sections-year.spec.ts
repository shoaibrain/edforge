/**
 * GET /academics/students/:id/sections with no academicYearId used to query the
 * key prefix `SEC_ENROLL#undefined#` and answer [] silently (Lane H finding).
 * It now reads the school's current year, as the attendance reads do, and
 * answers 400 ACADEMIC_YEAR_REQUIRED when there is no year to use.
 */
import { BadRequestException, Logger } from '@nestjs/common';
import { SectionEnrollmentService } from './section-enrollment.service';

const ctx = { tenantId: 'tenant-a', userId: 'admin', jwtToken: 'jwt', role: 'TenantAdmin' } as never;

function build(currentYear: { yearId: string } | null | 'fails' | 'none') {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(null),
    queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const identity = currentYear === 'none' ? undefined : {
    getCurrentAcademicYear: currentYear === 'fails'
      ? jest.fn().mockRejectedValue(new Error('identity down'))
      : jest.fn().mockResolvedValue(currentYear),
  };
  const svc = new SectionEnrollmentService(ddb, {} as never, {} as never, { schoolDays: jest.fn().mockResolvedValue([]), periodDetails: jest.fn().mockResolvedValue({ times: new Map(), names: new Map(), periods: [] }) } as never, {} as never, identity as never);
  return { svc, ddb, identity };
}

describe('student sections without a year (Lane H)', () => {
  beforeEach(() => { jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('a named year is used as given and identity is not asked', async () => {
    const { svc, ddb, identity } = build({ yearId: 'ay-current' });
    await svc.getStudentSections('student-1', 'ay-2', ctx, 'school-1');
    expect(ddb.queryGSI.mock.calls[0][3]).toBe('SEC_ENROLL#ay-2#');
    expect(identity!.getCurrentAcademicYear).not.toHaveBeenCalled();
  });

  it('no year: the school\'s current year is used', async () => {
    const { svc, ddb, identity } = build({ yearId: 'ay-current' });
    await svc.getStudentSections('student-1', undefined as never, ctx, 'school-1');
    expect(identity!.getCurrentAcademicYear).toHaveBeenCalledWith('school-1', ctx);
    expect(ddb.queryGSI.mock.calls[0][3]).toBe('SEC_ENROLL#ay-current#');
  });

  it.each([
    ['the school has no current year', null, 'school-1'],
    ['identity fails', 'fails', 'school-1'],
    ['no school was named', { yearId: 'ay-current' }, undefined],
  ] as const)('no year and %s: 400 ACADEMIC_YEAR_REQUIRED, never an "undefined" key', async (_n, current, school) => {
    const { svc, ddb } = build(current as never);
    const call = svc.getStudentSections('student-1', '' as never, ctx, school);
    await expect(call).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.getStudentSections('student-1', '' as never, ctx, school)).rejects.toMatchObject({ response: { code: 'ACADEMIC_YEAR_REQUIRED' } });
    expect(ddb.queryGSI).not.toHaveBeenCalled();
  });
});
