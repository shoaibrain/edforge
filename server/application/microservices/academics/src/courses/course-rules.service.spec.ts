import { Test } from '@nestjs/testing';
import { BadRequestException, ConflictException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import {
  CourseRulesService,
  normalizeCourseName,
  sectionsByGrade,
  suggestFreeCode,
  toHttpException,
  type EvaluateInput,
} from './course-rules.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { RequestContext } from '../common/entities/base.entity';
import { Course } from '../common/entities/course.entity';

const context: RequestContext = {
  userId: 'user-1',
  tenantId: 'tenant-1',
  email: 'admin@school.test',
  role: 'TenantAdmin',
  jwtToken: 'jwt',
};
const SCHOOL = 'school-1';

function course(overrides: Partial<Course>): Course {
  return {
    tenantId: 'tenant-1',
    entityKey: `COURSE#${SCHOOL}#${overrides.courseId}`,
    entityType: 'COURSE',
    courseId: 'c-x',
    courseCode: 'X',
    courseName: 'X',
    schoolId: SCHOOL,
    gradeLevels: ['6', '7'],
    credits: 1,
    subjectArea: 'mathematics',
    courseType: 'required',
    typicalDuration: 'year',
    isActive: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    version: 1,
    ...overrides,
  } as Course;
}

/** queryGSI answers by sort-key prefix, so each test lays out the rows it needs. */
function rows(bySk: Record<string, unknown[]>) {
  return async (_c: unknown, _i: string, _pk: string, sk: string) => ({ items: bySk[sk] ?? [], hasMore: false });
}

describe('CourseRulesService', () => {
  let service: CourseRulesService;
  const db = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(),
    queryGSI: jest.fn(),
    countGSI: jest.fn().mockResolvedValue(0),
  };
  const identity = { getSchool: jest.fn(), getAcademicSession: jest.fn() };
  const archetype = { getArchetype: jest.fn() };

  const evaluate = (input: Partial<EvaluateInput> & Pick<EvaluateInput, 'mode' | 'draft'>) =>
    service.evaluate({ schoolId: SCHOOL, includeWarnings: true, ...input }, context);

  beforeEach(async () => {
    jest.clearAllMocks();
    db.queryGSI.mockImplementation(rows({}));
    identity.getSchool.mockResolvedValue({ schoolId: SCHOOL, enabledGradeLevels: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'] });
    archetype.getArchetype.mockResolvedValue('PABSON');
    const module = await Test.createTestingModule({
      providers: [
        CourseRulesService,
        { provide: DynamoDBClientService, useValue: db },
        { provide: IdentityClientService, useValue: identity },
      ],
    }).compile();
    service = module.get(CourseRulesService);
    (service as any)._tenantMetadataReader = archetype;
  });

  describe('course code', () => {
    it('reports a taken code with the course that holds it and a free variant', async () => {
      db.queryGSI.mockImplementation(rows({ 'COURSE#': [course({ courseId: 'c-1', courseCode: 'MATH-101', courseName: 'Algebra I' })] }));
      const { errors } = await evaluate({ mode: 'create', draft: { courseCode: 'MATH-101' } });
      expect(errors).toEqual([
        expect.objectContaining({
          code: 'COURSE_CODE_TAKEN',
          field: 'courseCode',
          meta: { existingCourseId: 'c-1', suggestion: 'MATH-101-2' },
        }),
      ]);
    });

    it('is not checked on update (the code is immutable)', async () => {
      db.queryGSI.mockImplementation(rows({ 'COURSE#': [course({ courseCode: 'MATH-101' })] }));
      const { errors } = await evaluate({
        mode: 'update',
        draft: { courseCode: 'MATH-101' },
        existing: course({ courseId: 'c-2' }),
      });
      expect(errors).toEqual([]);
    });

    it('answers code availability', async () => {
      db.queryGSI.mockImplementation(rows({ 'COURSE#': [course({ courseId: 'c-1', courseCode: 'A1' }), course({ courseCode: 'A1-2' })] }));
      await expect(service.codeAvailability(SCHOOL, 'B1', context)).resolves.toEqual({ available: true });
      await expect(service.codeAvailability(SCHOOL, 'A1', context)).resolves.toEqual({
        available: false,
        existingCourseId: 'c-1',
        suggestion: 'A1-3',
      });
    });
  });

  describe('rule 1, grades offered', () => {
    it('lists grades the school does not offer, as written', async () => {
      const { errors } = await evaluate({ mode: 'create', draft: { gradeLevels: ['Class 6', '11', '12'] } });
      expect(errors[0]).toMatchObject({ code: 'COURSE_GRADE_NOT_OFFERED', meta: { grades: ['11', '12'] } });
    });

    it('skips the check for a school with no enabled grades', async () => {
      identity.getSchool.mockResolvedValue({ schoolId: SCHOOL });
      const { errors } = await evaluate({ mode: 'create', draft: { gradeLevels: ['11'] } });
      expect(errors).toEqual([]);
    });

    it('turns a missing school into a NotFoundException', async () => {
      identity.getSchool.mockRejectedValue({ response: { status: 404 } });
      await expect(evaluate({ mode: 'create', draft: { gradeLevels: ['6'] } })).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('rule 3, prerequisite cycles', () => {
    const a = course({ courseId: 'a', courseCode: 'A' });

    it('finds a loop back through prerequisites', async () => {
      db.queryGSI.mockImplementation(
        rows({ 'COURSE#': [a, course({ courseId: 'b', courseCode: 'B', prerequisites: ['c'] }), course({ courseId: 'c', courseCode: 'C', prerequisites: ['a'] })] }),
      );
      const { errors } = await evaluate({ mode: 'update', draft: { prerequisites: ['b'] }, existing: a });
      expect(errors[0]).toMatchObject({ code: 'COURSE_PREREQ_CYCLE', meta: { cycle: ['A', 'B', 'C', 'A'] } });
    });

    it('allows two courses that are each other’s corequisite', async () => {
      db.queryGSI.mockImplementation(rows({ 'COURSE#': [a, course({ courseId: 'b', courseCode: 'B', corequisites: ['a'] })] }));
      const { errors } = await evaluate({ mode: 'update', draft: { corequisites: ['b'] }, existing: a });
      expect(errors).toEqual([]);
    });

    it('counts a loop mixing a prerequisite and a corequisite', async () => {
      db.queryGSI.mockImplementation(rows({ 'COURSE#': [a, course({ courseId: 'b', courseCode: 'B', corequisites: ['a'] })] }));
      const { errors } = await evaluate({ mode: 'update', draft: { prerequisites: ['b'] }, existing: a });
      expect(errors[0]).toMatchObject({ code: 'COURSE_PREREQ_CYCLE', meta: { cycle: ['A', 'B', 'A'] } });
    });

    it('gives up beyond 10 hops', async () => {
      const chain = Array.from({ length: 12 }, (_, i) =>
        course({ courseId: `n${i}`, courseCode: `N${i}`, prerequisites: [i === 11 ? 'a' : `n${i + 1}`] }),
      );
      db.queryGSI.mockImplementation(rows({ 'COURSE#': [a, ...chain] }));
      const { errors } = await evaluate({ mode: 'update', draft: { prerequisites: ['n0'] }, existing: a });
      expect(errors).toEqual([]);
    });

    it('is not checked on create (nothing can point at a new course)', async () => {
      const { errors } = await evaluate({ mode: 'create', draft: { prerequisites: ['b'] } });
      expect(db.queryGSI).not.toHaveBeenCalled();
      expect(errors).toEqual([]);
    });
  });

  describe('rules 4 and 5', () => {
    it('refuses a course listed as both prerequisite and corequisite', async () => {
      const { errors } = await evaluate({ mode: 'create', draft: { prerequisites: ['b', 'c'], corequisites: ['c'] } });
      expect(errors[0]).toMatchObject({ code: 'COURSE_PREREQ_COREQ_OVERLAP', meta: { courseIds: ['c'] } });
    });

    it('judges an explicit credit type against the stored course type on update', async () => {
      const { errors } = await evaluate({
        mode: 'update',
        draft: { creditType: 'honors' },
        existing: course({ courseType: 'ap' }),
      });
      expect(errors[0]).toMatchObject({
        code: 'COURSE_CREDIT_TYPE_MISMATCH',
        meta: { courseType: 'ap', creditType: 'honors', allowed: ['ap'] },
      });
    });
  });

  describe('rule 6, possible duplicate (warning)', () => {
    it('names active courses with the same name and a shared grade', async () => {
      db.queryGSI.mockImplementation(
        rows({
          'COURSE#': [
            course({ courseId: 'c-1', courseCode: 'MATH-101', courseName: 'Algebra I', gradeLevels: ['6', '7'] }),
            course({ courseId: 'c-2', courseCode: 'MATH-37587', courseName: 'algebra  i', gradeLevels: ['7'] }),
            course({ courseId: 'c-3', courseCode: 'OLD', courseName: 'Algebra I', gradeLevels: ['6'], isActive: false }),
            course({ courseId: 'c-4', courseCode: 'G9', courseName: 'Algebra I', gradeLevels: ['9'] }),
          ],
        }),
      );
      const { errors, warnings } = await evaluate({
        mode: 'create',
        draft: { courseName: ' Algebra I ', gradeLevels: ['Class 6', '7'] },
      });
      expect(errors).toEqual([]);
      expect(warnings[0]).toMatchObject({ code: 'COURSE_POSSIBLE_DUPLICATE', severity: 'warning' });
      expect((warnings[0].meta as any).matches.map((m: any) => m.courseCode)).toEqual(['MATH-101', 'MATH-37587']);
    });

    it('leaves the edited course out of its own matches', async () => {
      const self = course({ courseId: 'c-1', courseName: 'Algebra I' });
      db.queryGSI.mockImplementation(rows({ 'COURSE#': [self] }));
      const { warnings } = await evaluate({ mode: 'update', draft: { courseName: 'Algebra I' }, existing: self });
      expect(warnings).toEqual([]);
    });

    it('is returned by a save, never thrown (ACAD-2.B03)', async () => {
      db.queryGSI.mockImplementation(rows({ 'COURSE#': [course({ courseName: 'Algebra I' })] }));
      await expect(
        service.assertValid({ mode: 'create', schoolId: SCHOOL, draft: { courseName: 'Algebra I', gradeLevels: ['6'] } }, context),
      ).resolves.toEqual([expect.objectContaining({ code: 'COURSE_POSSIBLE_DUPLICATE' })]);
    });

    it('judges an update that changes only the grades by the stored name', async () => {
      db.queryGSI.mockImplementation(rows({ 'COURSE#': [course({ courseId: 'c-1', courseName: 'Algebra I', gradeLevels: ['8'] })] }));
      const existing = course({ courseId: 'c-2', courseName: 'Algebra I', gradeLevels: ['7'] });
      const { warnings } = await evaluate({ mode: 'update', draft: { gradeLevels: ['7', '8'] }, existing });
      expect(warnings).toEqual([expect.objectContaining({ code: 'COURSE_POSSIBLE_DUPLICATE' })]);
      expect((await evaluate({ mode: 'update', draft: { courseType: 'required' }, existing })).warnings).toEqual([]);
    });
  });

  it('rule 6 ignores archived courses (ACAD-2.B07)', async () => {
    db.queryGSI.mockImplementation(rows({ 'COURSE#': [course({ courseName: 'Algebra I', archived: true })] }));
    expect((await evaluate({ mode: 'create', draft: { courseName: 'Algebra I', gradeLevels: ['6'] } })).warnings).toEqual([]);
  });

  describe('rule 7, grade band (warning)', () => {
    it('warns about Physics in Grade 7 for a PABSON school', async () => {
      const { warnings } = await evaluate({ mode: 'create', draft: { academicSubject: 'physics', gradeLevels: ['7'] } });
      expect(warnings[0]).toMatchObject({
        code: 'COURSE_GRADE_OUTSIDE_BAND',
        meta: { academicSubject: 'physics', band: ['11', '12'], outside: ['7'] },
      });
    });

    it('stays quiet for a GENERIC school', async () => {
      archetype.getArchetype.mockResolvedValue('GENERIC');
      const { warnings } = await evaluate({ mode: 'create', draft: { academicSubject: 'physics', gradeLevels: ['7'] } });
      expect(warnings).toEqual([]);
    });
  });

  describe('rule 8, credit hours (warning, ACAD-2.B06)', () => {
    it('warns about credits on a pre-primary course', async () => {
      const { warnings } = await evaluate({ mode: 'create', draft: { gradeLevels: ['PG', 'NUR'], credits: 10 } });
      expect(warnings).toEqual([expect.objectContaining({ code: 'COURSE_CREDITS_NOT_EXPECTED', field: 'credits', meta: { credits: 10 } })]);
      expect((await evaluate({ mode: 'create', draft: { gradeLevels: ['PG'], credits: 0 } })).warnings).toEqual([]);
    });

    it('warns when credits match no default for the subject in the course grades', async () => {
      const { warnings } = await evaluate({ mode: 'create', draft: { academicSubject: 'mathematics', gradeLevels: ['6', '7'], credits: 1 } });
      expect(warnings).toEqual([expect.objectContaining({
        code: 'COURSE_CREDITS_DIFFER_FROM_DEFAULT',
        meta: { credits: 1, academicSubject: 'mathematics', defaults: [{ grade: '6', creditHours: 5 }, { grade: '7', creditHours: 5 }] },
      })]);
      expect((await evaluate({ mode: 'create', draft: { academicSubject: 'english', gradeLevels: ['5', '6'], credits: 4 } })).warnings).toEqual([]);
    });

    it('says nothing without a default, for GENERIC, or when the PATCH leaves credits, subject and grades alone', async () => {
      expect((await evaluate({ mode: 'create', draft: { academicSubject: 'physics', gradeLevels: ['11'], credits: 3 } })).warnings).toEqual([]);
      const existing = course({ courseId: 'c-1', academicSubject: 'mathematics', gradeLevels: ['7'], credits: 1 });
      expect((await evaluate({ mode: 'update', draft: { courseType: 'required' }, existing })).warnings).toEqual([]);
      expect((await evaluate({ mode: 'update', draft: { credits: 2 }, existing })).warnings).toEqual([expect.objectContaining({ code: 'COURSE_CREDITS_DIFFER_FROM_DEFAULT' })]);
      archetype.getArchetype.mockResolvedValue('GENERIC');
      expect((await evaluate({ mode: 'create', draft: { academicSubject: 'mathematics', gradeLevels: ['7'], credits: 1 } })).warnings).toEqual([]);
    });
  });

  describe('impact', () => {
    it('counts sections, students by grade, exams and timetable placements', async () => {
      db.getItem.mockResolvedValue(course({ courseId: 'c-1', gradeLevels: ['6', '7', '8'] }));
      db.queryGSI.mockImplementation(
        rows({
          'SECTION#c-1#': [
            { sectionId: 's1', classPeriodId: 'p1', isActive: true },
            { sectionId: 's2', classPeriodId: 'p2', isActive: true },
            { sectionId: 's3', isActive: true },
          ],
          'SEC_ENROLL#s1#': [{ currentGradeLevel: '7' }, { currentGradeLevel: 'Class 7' }],
          'SEC_ENROLL#s2#': [{ currentGradeLevel: '7' }, { currentGradeLevel: '8' }],
        }),
      );
      db.countGSI.mockResolvedValue(2);

      await expect(service.impact('c-1', SCHOOL, context)).resolves.toEqual({
        activeSectionCount: 3,
        activeSectionsByGrade: [
          { grade: '7', sectionCount: 2 },
          { grade: '8', sectionCount: 1 },
        ],
        examCount: 2,
        timetableSlots: 2,
      });
      expect(db.countGSI).toHaveBeenCalledWith(
        expect.anything(),
        'GSI1',
        `tenant#tenant-1#school#${SCHOOL}`,
        'exam-course#',
        'begins_with',
        'courseId = :courseId',
        { ':courseId': 'c-1' },
      );
    });

    it('counts a legacy classroom whose isActive is the string "true", and no deleted one', async () => {
      db.getItem.mockResolvedValue(course({ courseId: 'c-1', gradeLevels: ['7'] }));
      db.queryGSI.mockImplementation(
        rows({
          'SECTION#c-1#': [
            { sectionId: 's1', isActive: true },
            { sectionId: 's2', isActive: 'true' },
            { sectionId: 's3', isActive: false },
            { sectionId: 's4', isActive: 'false' },
            { sectionId: 's5' },
          ],
        }),
      );

      await expect(service.countActiveSections('c-1', SCHOOL, context)).resolves.toBe(2);
      expect(db.queryGSI).toHaveBeenCalledWith(
        expect.anything(), 'GSI1', `TENANT#tenant-1#SCHOOL#${SCHOOL}`, 'SECTION#c-1#', 'begins_with',
        'entityType = :entityType', { ':entityType': 'SECTION' }, undefined, expect.any(Number), true, undefined,
      );
    });

    it('is a NotFoundException for an unknown course', async () => {
      db.getItem.mockResolvedValue(null);
      await expect(service.impact('nope', SCHOOL, context)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('assertValid (acadCourseRules)', () => {
    const setMode = (mode?: string) => {
      process.env.CORE_FLAGS_JSON = JSON.stringify(mode ? { academics: { acadCourseRules: mode } } : {});
    };
    const notOffered = { mode: 'create' as const, schoolId: SCHOOL, draft: { courseCode: 'NEW', gradeLevels: ['11'] } };
    let metric: jest.SpyInstance;
    beforeEach(() => { metric = jest.spyOn(process.stdout, 'write').mockImplementation(() => true); });
    afterEach(() => { metric.mockRestore(); delete process.env.CORE_FLAGS_JSON; });

    it('off: the new rules are not computed, and the code rule still refuses', async () => {
      setMode();
      await expect(service.assertValid(notOffered, context)).resolves.toEqual([]);
      expect(identity.getSchool).not.toHaveBeenCalled();
      db.queryGSI.mockImplementation(rows({ 'COURSE#': [course({ courseId: 'c-1', courseCode: 'NEW' })] }));
      await expect(service.assertValid(notOffered, context)).rejects.toBeInstanceOf(ConflictException);
    });

    it('warn: counts the would-be refusal by code and lets the write through', async () => {
      setMode('warn');
      await expect(service.assertValid(notOffered, context)).resolves.toEqual([]);
      const lines = metric.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('AcadCourseRule'));
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0])).toMatchObject({ code: 'COURSE_GRADE_NOT_OFFERED', Mode: 'warn', AcadCourseRule: 1 });
    });

    it('enforce: refuses with the first failure in the standard envelope', async () => {
      setMode('enforce');
      await expect(service.assertValid(notOffered, context)).rejects.toMatchObject({
        response: { code: 'COURSE_GRADE_NOT_OFFERED', meta: { grades: ['11'] } },
      });
    });
  });

  describe('usage (ACAD-2.B04)', () => {
    const YEAR = 'year-1';
    it('counts year offerings, active sections, distinct teachers and enrolled students per course', async () => {
      db.queryGSI.mockImplementation(async (_c: unknown, _i: string, pk: string, sk: string) => {
        if (sk === 'COURSE#') return { items: [
          { courseId: 'c-1', academicSessionId: 'term-1' }, { courseId: 'c-1', academicSessionId: 'term-2' },
          { courseId: 'c-2', academicSessionId: 'old-term' },
        ], hasMore: false };
        if (sk === 'SECTION#') return { items: [
          { sectionId: 's1', courseId: 'c-1', primaryTeacherId: 't1', coTeacherIds: ['t2'] },
          { sectionId: 's2', courseId: 'c-1', primaryTeacherId: 't2' },
          { sectionId: 's3', courseId: 'c-3', primaryTeacherId: 't3' },
          { sectionId: 'homeroom', primaryTeacherId: 't9' },
        ], hasMore: false };
        if (sk === 'SEC_ENROLL#') return { items: [
          { sectionId: 's1', studentId: 'a' }, { sectionId: 's2', studentId: 'a' }, { sectionId: 's2', studentId: 'b' },
          { sectionId: 's2', studentId: 'gone' }, { sectionId: 's3', studentId: 'c' },
        ], hasMore: false };
        if (sk === `ENROLLMENT#${YEAR}#`) return { items: [
          { studentId: 'a', status: 'enrolled' }, { studentId: 'b', status: 'active' }, { studentId: 'gone', status: 'withdrawn' },
          { studentId: 'c', status: 'enrolled' },
        ], hasMore: false };
        return { items: [], hasMore: false };
      });
      identity.getAcademicSession.mockImplementation(async (_s: string, id: string) =>
        id === 'old-term' ? { academicSessionId: id, academicYearId: 'year-0' } : { academicSessionId: id, academicYearId: YEAR });

      const result = await service.usage(SCHOOL, YEAR, context);

      expect(result.academicYearId).toBe(YEAR);
      expect(result.items).toEqual(expect.arrayContaining([
        { courseId: 'c-1', offeringCount: 2, activeSectionCount: 2, teacherCount: 2, enrolledStudentCount: 2 },
        { courseId: 'c-3', offeringCount: 0, activeSectionCount: 1, teacherCount: 1, enrolledStudentCount: 1 },
      ]));
      expect(result.items).toHaveLength(2);
      expect(result).not.toHaveProperty('unknownSessionIds');
      expect(identity.getAcademicSession).toHaveBeenCalledTimes(3);
      expect(db.queryGSI).toHaveBeenCalledWith(
        expect.anything(), 'GSI1', expect.any(String), 'SECTION#', 'begins_with',
        'academicYearId = :yearId AND isActive = :isActive', { ':yearId': YEAR, ':isActive': true },
        undefined, 500, true, undefined,
      );
    });

    it('leaves out an offering whose session is not found', async () => {
      db.queryGSI.mockImplementation(rows({ 'COURSE#': [{ courseId: 'c-1', academicSessionId: 'gone' }] }));
      identity.getAcademicSession.mockResolvedValue(null);
      await expect(service.usage(SCHOOL, YEAR, context)).resolves.toEqual({ academicYearId: YEAR, items: [], unknownSessionIds: ['gone'] });
    });

    it('counts the other offerings and lists each unknown session once', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
      db.queryGSI.mockImplementation(rows({ 'COURSE#': [
        { courseId: 'c-1', academicSessionId: 'term-1' }, { courseId: 'c-1', academicSessionId: 'gone' },
        { courseId: 'c-2', academicSessionId: 'gone' }, { courseId: 'c-3', academicSessionId: 'lost' },
        { courseId: 'c-4', academicSessionId: 'term-1' },
      ] }));
      identity.getAcademicSession.mockImplementation(async (_s: string, id: string) =>
        id === 'term-1' ? { academicSessionId: id, academicYearId: YEAR } : null);

      const result = await service.usage(SCHOOL, YEAR, context);

      expect(result.items.map((i) => [i.courseId, i.offeringCount])).toEqual([['c-1', 1], ['c-4', 1]]);
      expect(result.unknownSessionIds).toEqual(['gone', 'lost']);
      jest.restoreAllMocks();
    });

    it('fails when the identity service is down, even beside an unknown session', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
      db.queryGSI.mockImplementation(rows({ 'COURSE#': [
        { courseId: 'c-1', academicSessionId: 'gone' }, { courseId: 'c-2', academicSessionId: 'term-1' },
      ] }));
      const outage = new ServiceUnavailableException('Identity service is unreachable. Please try again later.');
      identity.getAcademicSession.mockImplementation(async (_s: string, id: string) => {
        if (id === 'gone') return null;
        throw outage;
      });
      await expect(service.usage(SCHOOL, YEAR, context)).rejects.toBe(outage);
      jest.restoreAllMocks();
    });

    it('warns once for each session it cannot find, with the session id and nothing about the school', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
      db.queryGSI.mockImplementation(rows({ 'COURSE#': [
        { courseId: 'c-1', academicSessionId: 'gone' }, { courseId: 'c-2', academicSessionId: 'gone' },
        { courseId: 'c-3', academicSessionId: 'term-1' },
      ] }));
      identity.getAcademicSession.mockImplementation(async (_s: string, id: string) =>
        id === 'gone' ? null : { academicSessionId: id, academicYearId: YEAR });

      const result = await service.usage(SCHOOL, YEAR, context);

      expect(result.items.map((i) => i.courseId)).toEqual(['c-3']);
      expect(warn.mock.calls).toEqual([['course usage: academic session gone not found; its offerings are left out']]);
      warn.mockRestore();
    });
  });

  it('reads every page of a query', async () => {
    const page1 = Buffer.from(JSON.stringify({ k: 1 })).toString('base64');
    db.queryGSI
      .mockResolvedValueOnce({ items: [course({ courseId: 'c-1', courseCode: 'A1' })], hasMore: true, lastEvaluatedKey: page1 })
      .mockResolvedValueOnce({ items: [course({ courseId: 'c-2', courseCode: 'B1' })], hasMore: false });
    await expect(service.codeAvailability(SCHOOL, 'B1', context)).resolves.toMatchObject({ existingCourseId: 'c-2' });
    expect(db.queryGSI.mock.calls[1][10]).toEqual({ k: 1 });
  });
});

describe('helpers', () => {
  it('normalizes names by case and spacing', () => {
    expect(normalizeCourseName('  Algebra   I ')).toBe('algebra i');
  });

  it('suggests a free code within 20 characters', () => {
    expect(suggestFreeCode('NCF-MATH-G68', new Set(['NCF-MATH-G68', 'NCF-MATH-G68-2']))).toBe('NCF-MATH-G68-3');
    const long = 'ABCDEFGHIJKLMNOPQRST';
    expect(suggestFreeCode(long, new Set([long]))).toBe('ABCDEFGHIJKLMNOPQR-2');
  });

  it('counts sections per grade, mapping students onto the listed labels', () => {
    expect(sectionsByGrade([['Class 9'], ['9', '10'], ['KG-1']], ['9'])).toEqual([
      { grade: '9', sectionCount: 2 },
      { grade: '10', sectionCount: 1 },
      { grade: 'KG-1', sectionCount: 1 },
    ]);
  });

  it('turns issues into coded HTTP errors in the { code, message, meta } envelope', () => {
    const taken = toHttpException({
      code: 'COURSE_CODE_TAKEN',
      severity: 'error',
      message: 'taken',
      meta: { existingCourseId: '11111111-1111-1111-1111-111111111111' },
    });
    expect(taken).toBeInstanceOf(ConflictException);
    expect(taken.getResponse()).toEqual({
      code: 'COURSE_CODE_TAKEN',
      message: 'taken',
      meta: { existingCourseId: '11111111-1111-1111-1111-111111111111' },
    });
    const cycle = toHttpException({ code: 'COURSE_PREREQ_CYCLE', severity: 'error', message: 'loop', meta: { cycle: ['A', 'A'] } });
    expect(cycle).toBeInstanceOf(BadRequestException);
    expect(cycle.getResponse()).toMatchObject({ meta: { cycle: ['A', 'A'] } });
  });
});
