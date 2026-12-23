import { NotFoundException } from '@nestjs/common';
import { StudentsService } from './students.service';
import { StudentsController } from './students.controller';

const principal = { tenantId: 't-1', userId: 'u-1', jwtToken: 'jwt', email: 'u@example.com', role: 'Principal' };
const admin = { ...principal, role: 'TenantAdmin' };

function student(primarySchoolId?: string) {
  return {
    tenantId: 't-1', entityKey: 'STUDENT#s-1', entityType: 'STUDENT', studentId: 's-1', firstName: 'Ava', lastName: 'Reed',
    dateOfBirth: '2013-03-14', gender: 'female', studentNumber: 'S1', primarySchoolId, currentGradeLevel: '8', status: 'active',
    enrollmentDate: '2024-08-26', createdAt: '2024-08-26T00:00:00.000Z', updatedAt: '2024-08-26T00:00:00.000Z',
  };
}

function makeService(primarySchoolId: string | undefined, attendsAskedSchool: boolean) {
  const dataScopeService = {
    resolveScope: jest.fn(async (_u: string, schoolId: string) => ({ type: 'school', schoolId, role: 'Principal' })),
    isStudentInScope: jest.fn().mockReturnValue(true),
    checkStudentInScope: jest.fn().mockResolvedValue(attendsAskedSchool),
  };
  const svc = new (StudentsService as any)(
    {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue(student(primarySchoolId)),
      queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
      batchGetItems: jest.fn().mockResolvedValue([]),
    },
    { publishStudentUpdated: jest.fn() },
    { getAcademicYears: jest.fn().mockResolvedValue([]) },
    {},
    dataScopeService,
    { getStudentEnrollmentHistory: jest.fn().mockResolvedValue([]) },
    { getStudentAttendanceSummary: jest.fn().mockRejectedValue(new Error('none')) },
    { emit: jest.fn() },
    {},
  ) as StudentsService;
  return { svc, dataScopeService };
}

describe('student profile reads the school the request names', () => {
  it('the controller hands the query school to the service', async () => {
    const service = { getStudentProfile: jest.fn().mockResolvedValue({}) };
    const controller = new (StudentsController as any)(service, {}, {}, {}, {}, {}, {}, {}, {}, {}) as StudentsController;
    await controller.getStudentProfile('s-1', 'school-a', { userId: 'u-1', tenantId: 't-1', globalRole: 'Principal' } as never, { headers: {} } as never);
    expect(service.getStudentProfile).toHaveBeenCalledWith('s-1', expect.objectContaining({ userId: 'u-1' }), 'school-a');
  });

  it('is a 404 when the student does not attend the named school', async () => {
    const { svc, dataScopeService } = makeService('school-b', false);
    await expect(svc.getStudentProfile('s-1', principal as never, 'school-a')).rejects.toThrow(NotFoundException);
    expect(dataScopeService.checkStudentInScope).toHaveBeenCalledWith(expect.objectContaining({ schoolId: 'school-a' }), 's-1', principal);
  });

  it('is a 404 for a non-admin when no school is known', async () => {
    const { svc } = makeService(undefined, true);
    await expect(svc.getStudentProfile('s-1', principal as never)).rejects.toThrow(NotFoundException);
  });

  it('reads the profile when the student attends the named school', async () => {
    const { svc } = makeService('school-a', true);
    await expect(svc.getStudentProfile('s-1', principal as never, 'school-a')).resolves.toMatchObject({ studentId: 's-1' });
  });

  it('TenantAdmin reads it without a school', async () => {
    const { svc } = makeService(undefined, true);
    await expect(svc.getStudentProfile('s-1', admin as never)).resolves.toBeDefined();
  });
});

describe('student record fails closed when no school is known', () => {
  it('is a 404 for a non-admin when neither the request nor the student names a school', async () => {
    const { svc } = makeService(undefined, true);
    await expect(svc.getStudent('s-1', principal as never)).rejects.toThrow(NotFoundException);
  });

  it('checks a student with no primary school against the named school', async () => {
    const { svc, dataScopeService } = makeService(undefined, false);
    await expect(svc.getStudent('s-1', principal as never, 'school-a')).rejects.toThrow(NotFoundException);
    expect(dataScopeService.checkStudentInScope).toHaveBeenCalled();
  });

  it('a school the student has left gets no current profile', async () => {
    const { svc } = makeService('school-b', true);
    await expect(svc.getStudentProfile('s-1', principal as never, 'school-a')).rejects.toMatchObject({ response: { code: 'STUDENT_LEFT_SCHOOL' } });
  });
});
