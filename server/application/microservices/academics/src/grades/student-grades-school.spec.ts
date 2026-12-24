import { Test } from '@nestjs/testing';
import { encodeKey } from '@app/common-utils';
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

const letters = (passAt: number) => [
  { letter: 'P', minPercentage: passAt, maxPercentage: 100, gpaPoints: 4, isPassing: true },
  { letter: 'F', minPercentage: 0, maxPercentage: passAt - 1, gpaPoints: 0, isPassing: false },
];
const policies = { getDefaultPolicyEntity: jest.fn(async (schoolId: string) => ({ letterGrades: letters(schoolId === 'school-a' ? 60 : 90) })) };

let service: GradesService;
beforeEach(async () => {
  jest.clearAllMocks();
  table.updateItem.mockImplementation(async () => ({ ...grade('school-a'), isFinal: true }));
  const moduleRef = await Test.createTestingModule({
    providers: [
      GradesService,
      { provide: DynamoDBClientService, useValue: table },
      { provide: AcademicsEventsService, useValue: events },
      { provide: GradingPolicyService, useValue: policies },
      { provide: DataScopeService, useValue: scope },
      { provide: AcademicAuditService, useFactory: () => new AcademicAuditService(table as never) },
    ],
  }).compile();
  service = moduleRef.get(GradesService);
});

describe('getStudentGrades reads only at the school the request names', () => {
  it('returns [] to a non-admin who names no school, without trusting the first row', async () => {
    table.queryGSI.mockResolvedValue({ items: [grade('school-b')], hasMore: false });
    await expect(service.getStudentGrades('s-1', 'y-1', principal)).resolves.toEqual([]);
    expect(scope.resolveScope).not.toHaveBeenCalled();
  });

  it('checks the student at the named school', async () => {
    table.queryGSI.mockResolvedValue({ items: [grade('school-b')], hasMore: false });
    scope.checkStudentInScope.mockResolvedValueOnce(false);
    await expect(service.getStudentGrades('s-1', 'y-1', principal, undefined, 'school-a')).resolves.toEqual([]);
    expect(scope.resolveScope).toHaveBeenCalledWith('u-1', 'school-a', principal);
  });

  it('returns the grades when the student is in scope at the named school', async () => {
    table.queryGSI.mockResolvedValue({ items: [grade('school-a')], hasMore: false });
    await expect(service.getStudentGrades('s-1', 'y-1', principal, undefined, 'school-a')).resolves.toHaveLength(1);
  });

  it('TenantAdmin reads without naming a school', async () => {
    table.queryGSI.mockResolvedValue({ items: [grade('school-b')], hasMore: false });
    await expect(service.getStudentGrades('s-1', 'y-1', admin)).resolves.toHaveLength(1);
  });

  it('returns only the named school\'s rows when the student has grades at two schools', async () => {
    table.queryGSI.mockResolvedValue({ items: [{ ...grade('school-a'), courseId: 'c-a' }, { ...grade('school-b'), courseId: 'c-b' }], hasMore: false });
    const got = await service.getStudentGrades('s-1', 'y-1', principal, undefined, 'school-a');
    expect(got.map((g) => g.courseId)).toEqual(['c-a']);
  });

  it('reads every page of the student\'s grades', async () => {
    table.queryGSI
      .mockResolvedValueOnce({ items: [{ ...grade('school-a'), courseId: 'c-1' }], hasMore: true, lastEvaluatedKey: encodeKey({ tenantId: 't-1', entityKey: 'GRADE#s-1#c-1#term-1', gsi2pk: 's-1', gsi2sk: 'GRADE#y-1#' }) })
      .mockResolvedValueOnce({ items: [{ ...grade('school-a'), courseId: 'c-2' }], hasMore: false });
    const got = await service.getStudentGrades('s-1', 'y-1', principal, undefined, 'school-a');
    expect(got.map((g) => g.courseId)).toEqual(['c-1', 'c-2']);
  });
});

describe('getStudentGrades fills a missing letter from each row\'s own school policy', () => {
  it('a TenantAdmin reading two schools gets each school\'s letter for the same score', async () => {
    table.queryGSI.mockResolvedValue({
      items: [
        { ...grade('school-b'), courseId: 'c-b', numericGrade: 80, letterGrade: undefined },
        { ...grade('school-a'), courseId: 'c-a', numericGrade: 80, letterGrade: undefined },
      ],
      hasMore: false,
    });
    const got = await service.getStudentGrades('s-1', 'y-1', admin);
    expect(got.map((g) => [g.courseId, g.letterGrade])).toEqual([['c-b', 'F'], ['c-a', 'P']]);
  });
});
