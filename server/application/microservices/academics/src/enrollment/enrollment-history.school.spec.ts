/**
 * #767 (W1C-1.7): every enrollment-history route needs the school it is read
 * at, and the service returns only that school's enrollments unless the
 * caller is a TenantAdmin.
 */
import { BadRequestException } from '@nestjs/common';
import { EnrollmentController } from './enrollment.controller';
import { EnrollmentService } from './enrollment.service';
import { StudentsController } from '../students/students.controller';

const tenant = { tenantId: 't', userId: 'u', globalRole: 'TenantUser' } as never;
const req = { headers: { authorization: 'Bearer j' } } as never;

function service(role: string) {
  const items = [
    { studentId: 's1', schoolId: 'school-a', academicYearId: 'y1', status: 'transferred' },
    { studentId: 's1', schoolId: 'school-b', academicYearId: 'y2', status: 'enrolled' },
  ];
  const ddb = { getClient: jest.fn().mockResolvedValue({}), queryGSI: jest.fn().mockResolvedValue({ items }) };
  const dataScope = {
    resolveScope: jest.fn().mockResolvedValue({ type: 'school', schoolId: 'school-b', role }),
    checkStudentInScope: jest.fn().mockResolvedValue(true),
  };
  return new EnrollmentService(ddb as never, {} as never, dataScope as never, {} as never, {} as never);
}
const ctx = (role: string) => ({ tenantId: 't', userId: 'u', email: '', role, jwtToken: 'j' });

describe('enrollment history is scoped to the named school (#767)', () => {
  it('a school-scoped caller gets only the named school\'s enrollments', async () => {
    const rows = await service('Principal').getStudentEnrollmentHistory('s1', ctx('TenantUser'), 'school-b');
    expect(rows.map((r) => r.schoolId)).toEqual(['school-b']);
  });

  it('a TenantAdmin gets the full history', async () => {
    const rows = await service('TenantAdmin').getStudentEnrollmentHistory('s1', ctx('TenantAdmin'), 'school-b');
    expect(rows.map((r) => r.schoolId)).toEqual(['school-a', 'school-b']);
  });

  it('GET /students/:id/enrollment refuses a request without schoolId', async () => {
    const history = jest.fn();
    const controller = new EnrollmentController({ getStudentEnrollmentHistory: history } as never, {} as never);
    await expect(controller.getStudentEnrollmentHistory('s1', undefined as never, tenant, req)).rejects.toBeInstanceOf(BadRequestException);
    expect(history).not.toHaveBeenCalled();
  });

  it('GET /students/:id/enrollments refuses a request without schoolId', async () => {
    const history = jest.fn();
    const controller = new (StudentsController as any)({}, {}, { getStudentEnrollmentHistory: history }, {}, {}, {});
    await expect(controller.getStudentEnrollments('s1', undefined, tenant, req)).rejects.toBeInstanceOf(BadRequestException);
    expect(history).not.toHaveBeenCalled();
  });
});
