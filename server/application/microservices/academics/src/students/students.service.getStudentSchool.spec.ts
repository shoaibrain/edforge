/**
 * FIN-1.15 (F-19) — GET /academics/students/:id?schoolId= answers only for a
 * student of that school, or one who was enrolled there (a transfer), so the
 * old school's statements and receipts still resolve.
 */
import { NotFoundException } from '@nestjs/common';
import { StudentsService } from './students.service';

const ctx = { tenantId: 'tenant-a', userId: 'user-1', jwtToken: 'jwt', email: 'a@b.c', role: 'TenantUser' };
const student = {
  tenantId: 'tenant-a',
  entityKey: 'STUDENT#s-1',
  entityType: 'STUDENT',
  studentId: 's-1',
  firstName: 'Priya',
  lastName: 'Adhikari',
  primarySchoolId: 'school-y',
  currentGradeLevel: '6',
  status: 'active',
};

function makeService(enrollments: Array<{ schoolId: string }> = []) {
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(student),
    queryGSI: jest.fn().mockResolvedValue({ items: enrollments, hasMore: false }),
  };
  const dataScopeService = {
    resolveScope: jest.fn().mockResolvedValue({ type: 'school' }),
    isStudentInScope: jest.fn().mockReturnValue(true),
  };
  const svc = new (StudentsService as any)(dynamoDBClient, {}, {}, {}, dataScopeService, {}, {}, { emit: jest.fn() }, {});
  return { svc: svc as StudentsService, dynamoDBClient, dataScopeService };
}

describe('StudentsService.getStudent — honours schoolId (FIN-1.15)', () => {
  it('answers for a student of the school asked about, without an enrollment lookup', async () => {
    const { svc, dynamoDBClient } = makeService();
    await expect(svc.getStudent('s-1', ctx as any, 'school-y')).resolves.toMatchObject({ studentId: 's-1', schoolId: 'school-y' });
    expect(dynamoDBClient.queryGSI).not.toHaveBeenCalled();
  });

  it("refuses another school's student with 404, before the data-scope check", async () => {
    const { svc, dataScopeService } = makeService([{ schoolId: 'school-z' }]);
    await expect(svc.getStudent('s-1', ctx as any, 'school-x')).rejects.toBeInstanceOf(NotFoundException);
    expect(dataScopeService.resolveScope).not.toHaveBeenCalled();
  });

  it('answers for a student who transferred from the school asked about, reporting their current school', async () => {
    const { svc, dynamoDBClient } = makeService([{ schoolId: 'school-y' }, { schoolId: 'school-x' }]);
    await expect(svc.getStudent('s-1', ctx as any, 'school-x')).resolves.toMatchObject({ schoolId: 'school-y' });
    // CORE-11.B03 — every page, filtered to this tenant (GSI2's key is the bare student id) and the school.
    expect(dynamoDBClient.queryGSI).toHaveBeenCalledWith(
      {}, 'GSI2', 's-1', 'ENROLLMENT#', 'begins_with',
      'tenantId = :tenantId AND schoolId = :schoolId', { ':tenantId': (ctx as { tenantId: string }).tenantId, ':schoolId': 'school-x' },
      undefined, 100, false, undefined,
    );
  });

  it('a lookup without schoolId is unchanged', async () => {
    const { svc, dynamoDBClient } = makeService();
    await expect(svc.getStudent('s-1', ctx as any)).resolves.toMatchObject({ studentId: 's-1' });
    expect(dynamoDBClient.queryGSI).not.toHaveBeenCalled();
  });

  it('the data-scope check still applies at the school asked about', async () => {
    const { svc, dataScopeService } = makeService([{ schoolId: 'school-x' }]);
    dataScopeService.isStudentInScope.mockReturnValue(false);
    await expect(svc.getStudent('s-1', ctx as any, 'school-x')).rejects.toBeInstanceOf(NotFoundException);
    expect(dataScopeService.resolveScope).toHaveBeenCalledWith('user-1', 'school-x', ctx);
  });
});
