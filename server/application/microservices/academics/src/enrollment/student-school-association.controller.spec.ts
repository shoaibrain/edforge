import { BadRequestException } from '@nestjs/common';
import { StudentSchoolAssociationController } from './student-school-association.controller';

/**
 * The association routes build their request context from the caller's own
 * token: the data scope follows the caller's global role, and the per-student
 * list is always scoped to a school (FIN-H.7).
 */
const tenant = (globalRole: 'TenantAdmin' | 'TenantUser') =>
  ({
    tenantId: 't1',
    userId: 'u1',
    username: 'parent-1',
    email: 'parent@school.test',
    emailVerified: true,
    globalRole,
  }) as any;
const req = { headers: { authorization: 'Bearer jwt-1' } } as any;

function make() {
  const enrollmentService = {
    getEnrollment: jest.fn().mockResolvedValue({ studentId: 's1', schoolId: 'school-1', academicYearId: 'y1' }),
    getStudentEnrollmentHistory: jest.fn().mockResolvedValue([]),
  };
  const identityClient = { getAcademicYears: jest.fn().mockResolvedValue([]) };
  const controller = new StudentSchoolAssociationController(enrollmentService as any, identityClient as any);
  return { controller, enrollmentService };
}

describe('StudentSchoolAssociationController context', () => {
  it.each(['TenantUser', 'TenantAdmin'] as const)('passes the caller global role %s, never a default', async (role) => {
    const { controller, enrollmentService } = make();
    await controller.findByComposite('school-1', 'y1', 's1', tenant(role), req).catch(() => undefined);
    const context = enrollmentService.getEnrollment.mock.calls[0][3];
    expect(context).toMatchObject({ role, userId: 'u1', tenantId: 't1', jwtToken: 'jwt-1', schoolId: 'school-1', emailVerified: true });
  });

  it('a per-student list without schoolId is refused before any read', async () => {
    const { controller, enrollmentService } = make();
    await expect(controller.listByStudent('s1', undefined as any, tenant('TenantUser'), req)).rejects.toBeInstanceOf(BadRequestException);
    expect(enrollmentService.getStudentEnrollmentHistory).not.toHaveBeenCalled();
  });

  it('a per-student list passes schoolId so the caller data scope applies', async () => {
    const { controller, enrollmentService } = make();
    await controller.listByStudent('s1', 'school-1', tenant('TenantUser'), req);
    expect(enrollmentService.getStudentEnrollmentHistory).toHaveBeenCalledWith('s1', expect.objectContaining({ role: 'TenantUser' }), 'school-1');
  });
});

describe('StudentSchoolAssociationController schoolYear (#1542)', () => {
  const years = [{ yearId: 'y1', name: '2082-2083', startDate: '2025-04-14' }, { yearId: 'y2', name: '2083-2084' }];

  function withYears() {
    const enrollment = { studentId: 's1', schoolId: 'school-1', academicYearId: 'y1', status: 'enrolled' };
    const enrollmentService = {
      getEnrollment: jest.fn().mockResolvedValue(enrollment),
      getStudentEnrollmentHistory: jest.fn().mockResolvedValue([enrollment, { ...enrollment, academicYearId: 'y2' }]),
    };
    const identityClient = { getAcademicYears: jest.fn().mockResolvedValue(years) };
    return new StudentSchoolAssociationController(enrollmentService as any, identityClient as any);
  }

  it('the single read resolves the year identity returns by yearId', async () => {
    const ssa = await withYears().findByComposite('school-1', 'y1', 's1', tenant('TenantUser'), req);
    expect(ssa.schoolYear).toEqual({ schoolYear: 2082, schoolYearDescription: '2082-2083' });
  });

  it('the list resolves each enrollment\'s year by yearId', async () => {
    const { items } = await withYears().listByStudent('s1', 'school-1', tenant('TenantUser'), req);
    expect(items.map((i) => i.schoolYear?.schoolYearDescription)).toEqual(['2082-2083', '2083-2084']);
  });
});
