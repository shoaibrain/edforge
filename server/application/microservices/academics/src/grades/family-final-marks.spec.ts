import { describe, expect, it, jest } from '@jest/globals';
import { DataScopeService } from '../common/services/data-scope.service';
import { GradesService } from './grades.service';

const SCHOOL = 'school-1';
const ctx = { tenantId: 't', userId: 'user-me', email: 'me@example.test', role: 'StandardUser', jwtToken: 'jwt', username: 'user-me' } as never;
const me = { studentId: 'me', entityType: 'STUDENT', primarySchoolId: SCHOOL, portalUserId: 'user-me', guardians: [{ userId: 'user-me' }] };
const row = (courseId: string, isFinal: boolean) => ({
  gradeId: courseId, studentId: 'me', schoolId: SCHOOL, courseId, termId: 'term-1', academicYearId: 'ay1',
  numericGrade: 80, letterGrade: 'B', isFinal, teacherComment: `COMMENT-${courseId}`,
});
const rows = [row('done', true), row('draft', false)];

function service(role: string) {
  const ddb = {
    getClient: jest.fn(async () => ({})),
    query: jest.fn(async () => ({ items: [{ studentId: 'me' }], hasMore: false })),
    queryGSI: jest.fn(async (...args: unknown[]) => ({ items: String(args[3]).startsWith('GRADE#') ? rows : [me], hasMore: false })),
    getItem: jest.fn(async (_c: unknown, _t: unknown, key: string) =>
      key.startsWith('GRADE#') ? rows.find((r) => key.includes(r.courseId)) : me),
  };
  const out = Object.create(GradesService.prototype) as GradesService;
  Object.assign(out, {
    dynamoDBClient: ddb,
    dataScopeService: new DataScopeService({ getUserRole: jest.fn(async () => ({ role })) } as never, ddb as never),
    logger: { debug() {}, warn() {}, log() {} },
  });
  return out;
}

describe.each(['Student', 'Parent'])('marks a %s reads', (role) => {
  it('lists final marks only', async () => {
    const list = await service(role).getStudentGrades('me', 'ay1', ctx, undefined, SCHOOL);
    expect(list.map((g) => g.courseId)).toEqual(['done']);
    expect(JSON.stringify(list)).not.toContain('COMMENT-draft');
  });

  it('finds a final mark and not a draft one', async () => {
    await expect(service(role).getGrade('me', 'done', 'term-1', ctx, SCHOOL)).resolves.toMatchObject({ teacherComment: 'COMMENT-done' });
    await expect(service(role).getGrade('me', 'draft', 'term-1', ctx, SCHOOL)).rejects.toThrow('not found');
  });
});

describe('the grade overview a family reads', () => {
  it.each([['Student', 1], ['Principal', 2]])('counts for %s the rows they may see', async (role, expected) => {
    const out = service(role);
    const seen: unknown[] = [];
    Object.assign(out, {
      gradingPolicyService: { getEffectiveGradeScale: async () => ({ minimumPassingGrade: 40, roundingRule: 'none', letterGrades: [] }) },
      dynamoDBClient: {
        getClient: async () => ({}),
        queryGSI: async (...args: unknown[]) => {
          if (args[3] !== 'GRADE#') return { items: [], hasMore: false };
          return { items: rows, hasMore: false };
        },
      },
      dataScopeService: {
        resolveScope: async () => (role === 'Student' ? { type: 'student', studentIds: ['me'] } : { type: 'school' }),
        filterByStudentScope: (_s: unknown, items: unknown[]) => items,
      },
      logger: { debug: (m: string) => seen.push(m), warn() {}, log() {} },
    });
    const overview = await out.getGradeOverview(`${SCHOOL}-${role}`, 'ay1', ctx);
    expect(overview.coursePerformance.length).toBe(expected);
  });
});

describe('marks staff read', () => {
  it('include drafts', async () => {
    const list = await service('Principal').getStudentGrades('me', 'ay1', ctx, undefined, SCHOOL);
    expect(list.map((g) => g.courseId)).toEqual(['done', 'draft']);
    await expect(service('Principal').getGrade('me', 'draft', 'term-1', ctx, SCHOOL)).resolves.toMatchObject({ isFinal: false });
  });
});
