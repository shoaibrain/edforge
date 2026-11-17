/**
 * CORE-2.B02c: per-student enrollment reads use checkStudentInScope, which
 * (under studentReadScope) also checks the student's school for school-scope
 * roles. Out of scope keeps each read's answer: getEnrollment 404, history [].
 */
import { NotFoundException } from '@nestjs/common';
import { EnrollmentService } from './enrollment.service';

const ctx = { tenantId: 't', userId: 'u', email: '', role: 'TenantUser', jwtToken: 'j' };

function build(inScope: boolean) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue({ studentId: 'student-1', schoolId: 'school-1', academicYearId: 'y', status: 'enrolled' }),
    query: jest.fn().mockResolvedValue({ items: [] }),
    queryGSI: jest.fn().mockResolvedValue({ items: [] }),
  };
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: 'school-1', role: 'Staff' }),
    checkStudentInScope: jest.fn().mockResolvedValue(inScope),
  };
  const service = new EnrollmentService(ddb as never, {} as never, dataScope as never, {} as never, {} as never);
  return { service, ddb, dataScope };
}

describe('EnrollmentService per-student reads — scope (CORE-2.B02c)', () => {
  it('getEnrollment: out of scope → 404 without reading the enrollment', async () => {
    const { service, ddb, dataScope } = build(false);
    await expect(service.getEnrollment('school-1', 'y', 'student-1', ctx)).rejects.toBeInstanceOf(NotFoundException);
    expect(dataScope.checkStudentInScope).toHaveBeenCalledWith(expect.objectContaining({ type: 'school' }), 'student-1', ctx);
    expect(ddb.getItem).not.toHaveBeenCalled();
  });

  it('getStudentEnrollmentHistory: out of scope → []', async () => {
    const { service, dataScope } = build(false);
    await expect(service.getStudentEnrollmentHistory('student-1', ctx, 'school-1')).resolves.toEqual([]);
    expect(dataScope.checkStudentInScope).toHaveBeenCalledWith(expect.anything(), 'student-1', ctx);
  });

  it('in scope, getEnrollment reads the enrollment', async () => {
    const { service, ddb } = build(true);
    await service.getEnrollment('school-1', 'y', 'student-1', ctx).catch(() => undefined);
    expect(ddb.getItem).toHaveBeenCalled();
  });
});
