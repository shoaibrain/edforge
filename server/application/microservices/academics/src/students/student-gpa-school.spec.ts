import { describe, expect, it, jest } from '@jest/globals';
import { StudentsController } from './students.controller';
import { GpaCalculatorService } from '../grades/gpa-calculator.service';
import { GradesService } from '../grades/grades.service';
import { encodeKey } from '@app/common-utils';

const tenant = { tenantId: 't', jwtToken: 'j' } as any;
const req = { user: { sub: 'u', email: 'x@example.com', 'custom:userRole': 'Parent' }, headers: {} } as any;

function controller(inScope: boolean) {
  const c = Object.create(StudentsController.prototype) as any;
  c.logger = { log: () => undefined };
  c.buildContext = () => ({ userId: 'u', tenantId: 't', email: 'x@example.com', role: 'Parent', jwtToken: 'j' });
  c.gradesService = {
    getStudentGrades: jest.fn(async () => []),
    canReadStudentGrades: jest.fn(async () => inScope),
  };
  c.gpaCalculatorService = { calculateGpa: jest.fn(async () => ({ cumulativeGpa: 3.7 })) };
  return c;
}

describe('the grade average on the student grades read', () => {
  it('is not worked out for a student the caller cannot read', async () => {
    const c = controller(false);
    const out = await c.getStudentGrades('s-other', 'school-a', 'ay-1', undefined, tenant, req);
    expect(out.gpa).toBeNull();
    expect(c.gpaCalculatorService.calculateGpa).not.toHaveBeenCalled();
  });

  it('is worked out at the named school for a student in scope', async () => {
    const c = controller(true);
    const out = await c.getStudentGrades('s-1', 'school-a', 'ay-1', undefined, tenant, req);
    expect(out.gpa).toEqual({ cumulativeGpa: 3.7 });
    expect(c.gpaCalculatorService.calculateGpa).toHaveBeenCalledWith('s-1', 'ay-1', expect.anything(), 'school-a');
  });
});

describe('GpaCalculatorService at a school', () => {
  const grade = (schoolId: string, gpaPoints: number) => ({
    studentId: 's-1', schoolId, courseId: `c-${schoolId}`, termId: 'q1', academicYearId: 'ay-1', isFinal: true, gpaPoints, credits: 1, tenantId: 't',
  });
  const dyn = {
    getClient: jest.fn(async () => ({})),
    queryGSI: jest.fn(async () => ({ items: [grade('school-a', 4), grade('school-b', 1)], hasMore: false })),
    batchGetItems: jest.fn(async () => [
      { courseId: 'c-school-a', credits: 1 },
      { courseId: 'c-school-b', credits: 1 },
    ]),
  } as any;
  const policies = { getDefaultPolicyEntity: jest.fn(async () => null) } as any;
  const ctx = { userId: 'u', tenantId: 't', email: 'x@example.com', role: 'Principal', jwtToken: 'j' } as any;

  it('counts only the named school\'s grades', async () => {
    const out = await new GpaCalculatorService(dyn, policies).calculateGpa('s-1', 'ay-1', ctx, 'school-a');
    expect(out.cumulativeGpa).toBe(4);
  });

  it('counts every school when none is named', async () => {
    const out = await new GpaCalculatorService(dyn, policies).calculateGpa('s-1', 'ay-1', ctx);
    expect(out.cumulativeGpa).toBe(2.5);
  });
});

describe('GradesService.canReadStudentGrades', () => {
  const svc = (inScope: boolean) => {
    const s = Object.create(GradesService.prototype) as any;
    s.dataScopeService = { resolveScope: jest.fn(async () => ({ type: 'school' })), checkStudentInScope: jest.fn(async () => inScope) };
    return s as GradesService;
  };
  const ctx = (role: string) => ({ userId: 'u', tenantId: 't', email: 'x@example.com', role, jwtToken: 'j' }) as any;

  it('needs a school for anyone but a tenant admin', async () => {
    await expect(svc(true).canReadStudentGrades('s', ctx('Teacher'))).resolves.toBe(false);
    await expect(svc(true).canReadStudentGrades('s', ctx('TenantAdmin'))).resolves.toBe(true);
  });

  it('follows the student scope at the named school', async () => {
    await expect(svc(false).canReadStudentGrades('s', ctx('Parent'), 'school-a')).resolves.toBe(false);
    await expect(svc(true).canReadStudentGrades('s', ctx('Parent'), 'school-a')).resolves.toBe(true);
  });
});

describe('GpaCalculatorService reads every page of grades', () => {
  it('counts a grade on the second page', async () => {
    const row = (courseId: string, gpaPoints: number) => ({
      studentId: 's-1', schoolId: 'school-a', courseId, termId: 'q1', academicYearId: 'ay-1', isFinal: true, gpaPoints, credits: 1, tenantId: 't',
    });
    const queryGSI = jest.fn()
      .mockResolvedValueOnce({ items: [row('c-1', 4)], hasMore: true, lastEvaluatedKey: encodeKey({ entityKey: 'GRADE#k1' }) } as never)
      .mockResolvedValueOnce({ items: [row('c-2', 2)], hasMore: false } as never);
    const dyn = {
      getClient: jest.fn(async () => ({})),
      queryGSI,
      batchGetItems: jest.fn(async () => [{ courseId: 'c-1', credits: 1 }, { courseId: 'c-2', credits: 1 }]),
    } as any;
    const out = await new GpaCalculatorService(dyn, { getDefaultPolicyEntity: jest.fn(async () => null) } as any)
      .calculateGpa('s-1', 'ay-1', { userId: 'u', tenantId: 't', email: 'x@example.com', role: 'Principal', jwtToken: 'j' } as any, 'school-a');
    expect(queryGSI).toHaveBeenCalledTimes(2);
    expect(out.cumulativeGpa).toBe(3);
  });
});

describe('GpaCalculatorService counts published grades only', () => {
  it('leaves out a draft grade, which is not final until it is published', async () => {
    const row = (courseId: string, gpaPoints: number, isFinal: boolean) => ({
      studentId: 's-1', schoolId: 'school-a', courseId, termId: 'q1', academicYearId: 'ay-1', isFinal, gpaPoints, credits: 1, tenantId: 't',
    });
    const dyn = {
      getClient: jest.fn(async () => ({})),
      queryGSI: jest.fn(async () => ({ items: [row('c-1', 4, true), row('c-2', 0, false)], hasMore: false })),
      batchGetItems: jest.fn(async () => [{ courseId: 'c-1', credits: 1 }, { courseId: 'c-2', credits: 1 }]),
    } as any;
    const out = await new GpaCalculatorService(dyn, { getDefaultPolicyEntity: jest.fn(async () => null) } as any)
      .calculateGpa('s-1', 'ay-1', { userId: 'u', tenantId: 't', email: 'x@example.com', role: 'Parent', jwtToken: 'j' } as any, 'school-a');
    expect(out.cumulativeGpa).toBe(4);
    expect(out.totalCredits).toBe(1);
  });
});
