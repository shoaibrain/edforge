import { Test } from '@nestjs/testing';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { GradesService } from './grades.service';
import { GradingPolicyService } from './grading-policy.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { RequestContext } from '../common/entities/base.entity';

const table = {
  getClient: jest.fn().mockResolvedValue({}),
  getItem: jest.fn(),
  updateItem: jest.fn(),
  putItem: jest.fn(),
  queryGSI: jest.fn().mockResolvedValue({ items: [] }),
};
const scope = {
  resolveScope: jest.fn(async (_u: string, schoolId: string) => ({ type: 'school', schoolId, role: 'Principal' })),
  isStudentInScope: jest.fn().mockReturnValue(true),
  checkStudentInScope: jest.fn().mockResolvedValue(true),
};
const events = { publishEvent: jest.fn(), publishGradeFinalized: jest.fn().mockResolvedValue(undefined) };

const principal: RequestContext = { userId: 'u-1', tenantId: 't-1', email: 'u@example.com', role: 'Principal', jwtToken: 'jwt' };
const admin: RequestContext = { ...principal, role: 'TenantAdmin' };

function grade(schoolId?: string) {
  return {
    tenantId: 't-1', entityKey: 'GRADE#s-1#c-1#term-1', studentId: 's-1', courseId: 'c-1', termId: 'term-1',
    academicYearId: 'y-1', schoolId, numericGrade: 80, assignments: [], isFinal: false, version: 1,
  };
}

let service: GradesService;
beforeEach(async () => {
  jest.clearAllMocks();
  table.updateItem.mockImplementation(async () => ({ ...grade('school-a'), isFinal: true }));
  const moduleRef = await Test.createTestingModule({
    providers: [
      GradesService,
      { provide: DynamoDBClientService, useValue: table },
      { provide: AcademicsEventsService, useValue: events },
      { provide: GradingPolicyService, useValue: { getDefaultPolicyEntity: jest.fn() } },
      { provide: DataScopeService, useValue: scope },
      { provide: AcademicAuditService, useFactory: () => new AcademicAuditService(table as never) },
    ],
  }).compile();
  service = moduleRef.get(GradesService);
});

describe('finalizeGrade checks the grade against the school the request names', () => {
  it('refuses a grade at another school', async () => {
    table.getItem.mockResolvedValue(grade('school-b'));
    await expect(service.finalizeGrade('s-1', 'c-1', 'term-1', principal, 'school-a')).rejects.toThrow(ForbiddenException);
    expect(table.updateItem).not.toHaveBeenCalled();
  });

  it('refuses when the request names no school', async () => {
    table.getItem.mockResolvedValue(grade('school-a'));
    await expect(service.finalizeGrade('s-1', 'c-1', 'term-1', principal)).rejects.toThrow(ForbiddenException);
    expect(table.updateItem).not.toHaveBeenCalled();
  });

  it('checks the student against the named school when the grade carries none', async () => {
    table.getItem.mockResolvedValue(grade(undefined));
    scope.checkStudentInScope.mockResolvedValueOnce(false);
    await expect(service.finalizeGrade('s-1', 'c-1', 'term-1', principal, 'school-a')).rejects.toThrow(ForbiddenException);
    expect(scope.resolveScope).toHaveBeenCalledWith('u-1', 'school-a', principal);
    expect(table.updateItem).not.toHaveBeenCalled();
  });

  it('finalizes a grade at the named school', async () => {
    table.getItem.mockResolvedValue(grade('school-a'));
    await expect(service.finalizeGrade('s-1', 'c-1', 'term-1', principal, 'school-a')).resolves.toMatchObject({ isFinal: true });
    expect(scope.resolveScope).toHaveBeenCalledWith('u-1', 'school-a', principal);
  });

  it('TenantAdmin may finalize without naming a school', async () => {
    table.getItem.mockResolvedValue(grade('school-b'));
    await expect(service.finalizeGrade('s-1', 'c-1', 'term-1', admin)).resolves.toMatchObject({ isFinal: true });
  });
});

describe('getGrade fails closed when no school is known', () => {
  it('is a 404 for a non-admin when neither the request nor the grade names a school', async () => {
    table.getItem.mockResolvedValue(grade(undefined));
    await expect(service.getGrade('s-1', 'c-1', 'term-1', principal)).rejects.toThrow(NotFoundException);
  });

  it('is a 404 for a non-admin when the grade belongs to another school', async () => {
    table.getItem.mockResolvedValue(grade('school-b'));
    await expect(service.getGrade('s-1', 'c-1', 'term-1', principal, 'school-a')).rejects.toThrow(NotFoundException);
  });

  it('reads a grade at the named school', async () => {
    table.getItem.mockResolvedValue(grade('school-a'));
    await expect(service.getGrade('s-1', 'c-1', 'term-1', principal, 'school-a')).resolves.toMatchObject({ studentId: 's-1' });
  });

  it('TenantAdmin still reads it', async () => {
    table.getItem.mockResolvedValue(grade(undefined));
    await expect(service.getGrade('s-1', 'c-1', 'term-1', admin)).resolves.toMatchObject({ studentId: 's-1' });
  });
});
