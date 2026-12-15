/**
 * ExamCoursesService spec — ELS.2 grade-level overlap guard.
 *
 * Covers the new `addExamCourse` check that rejects attaching a Course
 * whose `gradeLevels[]` has no overlap with the parent Exam's `gradeLevels[]`.
 * Pre-ELS.1 legacy exams (no gradeLevels) and pre-curated courses (no
 * gradeLevels) skip the check — both degrade to the legacy "all-grades"
 * behavior so already-deployed data is unaffected.
 */

import { describe, expect, it, jest } from '@jest/globals';
import { BadRequestException } from '@nestjs/common';
import { ExamCoursesService } from './exam-courses.service';
import { RequestContext } from '../common/entities/base.entity';
import type { Exam } from '../common/entities/exam.entity';
import type { Course } from '../common/entities/course.entity';

const ctx: RequestContext = {
  userId: 'user-uuid',
  tenantId: '11111111-1111-1111-1111-111111111111',
  email: 'op@example.com',
  role: 'TenantAdmin',
  jwtToken: 'jwt',
};

const SCHOOL_ID = '22222222-2222-2222-2222-222222222222';
const EXAM_ID = '33333333-3333-3333-3333-333333333333';
const COURSE_ID = '44444444-4444-4444-4444-444444444444';

const baseDto = {
  schoolId: SCHOOL_ID,
  courseId: COURSE_ID,
  maxMarks: 100,
  passingMarks: 40,
};

function makeService(exam: Partial<Exam>, course: Partial<Course> | null, papers: Array<{ courseId: string; isActive?: boolean; [k: string]: unknown }> = [], identity?: any) {
  const dynamoDBClient = {
    getClient: jest.fn(async () => ({}) as any),
    getItem: jest.fn(async (_client: any, _tid: string, entityKey: string) => {
      if (entityKey.startsWith('EXAM#')) {
        return exam ? ({ status: 'draft', schoolId: SCHOOL_ID, ...exam } as Exam) : null;
      }
      if (entityKey.startsWith('COURSE#')) {
        return course as Course | null;
      }
      return null;
    }),
    queryGSI: jest.fn(async () => ({ items: papers, hasMore: false })),
    putItem: jest.fn(async () => undefined),
  } as any;
  const eventsService = {
    publishExamCourseAdded: jest.fn(async () => undefined),
  } as any;
  return new ExamCoursesService(dynamoDBClient, eventsService, { check: async () => undefined } as never, identity);
}

describe('ExamCoursesService.addExamCourse — ELS.2 grade-level overlap', () => {
  it('accepts a course whose gradeLevels overlap with exam.gradeLevels', async () => {
    const service = makeService(
      { gradeLevels: ['2'] },
      {
        courseId: COURSE_ID,
        courseName: 'Mathematics Grade 2',
        courseCode: 'MATH2',
        academicSubject: 'mathematics',
        gradeLevels: ['1', '2', '3'],
      } as Course,
    );
    await expect(service.addExamCourse(EXAM_ID, baseDto, ctx)).resolves.toBeDefined();
  });

  it('accepts a grade-split exam ["9","10"] paired with a multi-grade course', async () => {
    const service = makeService(
      { gradeLevels: ['9', '10'] },
      {
        courseId: COURSE_ID,
        courseName: 'Optional Mathematics G9/G10',
        courseCode: 'OPMATH910',
        academicSubject: 'optional_mathematics',
        gradeLevels: ['9', '10'],
      } as Course,
    );
    await expect(service.addExamCourse(EXAM_ID, baseDto, ctx)).resolves.toBeDefined();
  });

  it('rejects a Grade 8-only course on a Grade 2 exam (no overlap)', async () => {
    const service = makeService(
      { gradeLevels: ['2'] },
      {
        courseId: COURSE_ID,
        courseName: 'Algebra Grade 8',
        courseCode: 'ALG8',
        academicSubject: 'mathematics',
        gradeLevels: ['8'],
      } as Course,
    );
    await expect(service.addExamCourse(EXAM_ID, baseDto, ctx)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('error payload uses EXAM_COURSE_GRADE_MISMATCH and surfaces both sets', async () => {
    const service = makeService(
      { gradeLevels: ['2'] },
      {
        courseId: COURSE_ID,
        courseName: 'Algebra Grade 8',
        courseCode: 'ALG8',
        academicSubject: 'mathematics',
        gradeLevels: ['8'],
      } as Course,
    );
    try {
      await service.addExamCourse(EXAM_ID, baseDto, ctx);
      throw new Error('expected BadRequestException');
    } catch (err: any) {
      expect(err).toBeInstanceOf(BadRequestException);
      const body = err.getResponse();
      expect(body.errorCode).toBe('EXAM_COURSE_GRADE_MISMATCH');
      expect(body.courseGradeLevels).toEqual(['8']);
      expect(body.examGradeLevels).toEqual(['2']);
    }
  });

  it('back-compat: legacy exam without gradeLevels skips overlap check', async () => {
    const service = makeService(
      { gradeLevels: undefined },
      {
        courseId: COURSE_ID,
        courseName: 'Algebra Grade 8',
        courseCode: 'ALG8',
        academicSubject: 'mathematics',
        gradeLevels: ['8'],
      } as Course,
    );
    await expect(service.addExamCourse(EXAM_ID, baseDto, ctx)).resolves.toBeDefined();
  });

  it('back-compat: course without gradeLevels skips overlap check', async () => {
    const service = makeService(
      { gradeLevels: ['2'] },
      {
        courseId: COURSE_ID,
        courseName: 'Legacy Course',
        courseCode: 'LEG',
        academicSubject: 'mathematics',
        gradeLevels: [],
      } as unknown as Course,
    );
    await expect(service.addExamCourse(EXAM_ID, baseDto, ctx)).resolves.toBeDefined();
  });
});

describe('ExamCoursesService — paper sitting (#1743)', () => {
  const course = { courseId: COURSE_ID, courseName: 'Science', courseCode: 'SCI', gradeLevels: ['6', '7'] } as Course;
  const exam = { gradeLevels: ['1', '6', '7'], startDate: '2027-01-05', endDate: '2027-01-14' };

  it('stores a sitting inside the exam dates', async () => {
    const service = makeService(exam, course);
    const out = await service.addExamCourse(EXAM_ID, { ...baseDto, sittingDate: '2027-01-06', startTime: '06:00', endTime: '09:00' }, ctx);
    expect(out).toMatchObject({ sittingDate: '2027-01-06', startTime: '06:00', endTime: '09:00' });
  });

  it('refuses a sitting outside the exam dates', async () => {
    const service = makeService(exam, course);
    await expect(service.addExamCourse(EXAM_ID, { ...baseDto, sittingDate: '2027-01-20' }, ctx))
      .rejects.toMatchObject({ response: { errorCode: 'PAPER_SITTING_OUTSIDE_EXAM' } });
  });

  it('refuses times without a day, or an end before the start', async () => {
    const service = makeService(exam, course);
    await expect(service.addExamCourse(EXAM_ID, { ...baseDto, startTime: '06:00', endTime: '09:00' }, ctx))
      .rejects.toMatchObject({ response: { errorCode: 'PAPER_SITTING_INVALID' } });
    await expect(service.addExamCourse(EXAM_ID, { ...baseDto, sittingDate: '2027-01-06', startTime: '09:00', endTime: '06:00' }, ctx))
      .rejects.toMatchObject({ response: { errorCode: 'PAPER_SITTING_INVALID' } });
  });

  it('accepts a course taught in only some of the exam grades', async () => {
    const service = makeService(exam, course);
    await expect(service.addExamCourse(EXAM_ID, baseDto, ctx)).resolves.toBeDefined();
  });

  it('clears a sitting with null on update', async () => {
    const existing = { examCourseId: 'ec', examId: EXAM_ID, schoolId: SCHOOL_ID, courseId: COURSE_ID, maxMarks: 100, passingMarks: 35, version: 1, sittingDate: '2027-01-06', startTime: '06:00', endTime: '09:00' };
    const updateItem = jest.fn(async () => ({ ...existing, version: 2 }));
    const dynamoDBClient = {
      getClient: jest.fn(async () => ({}) as any),
      getItem: jest.fn(async (_c: any, _t: string, key: string) => (key.startsWith('EXAM#') ? { status: 'scheduled', schoolId: SCHOOL_ID, ...exam } : existing)),
      updateItem,
    } as any;
    const service = new ExamCoursesService(dynamoDBClient, { publishExamCourseUpdated: jest.fn(async () => undefined) } as any, { check: async () => undefined } as never);
    await service.updateExamCourse(EXAM_ID, 'ec', { sittingDate: null, startTime: null, endTime: null }, ctx);
    expect((updateItem.mock.calls[0] as unknown[])[3]).toContain('REMOVE sittingDate, startTime, endTime');
  });

  it('refuses clearing the day while times stay', async () => {
    const existing = { examCourseId: 'ec', examId: EXAM_ID, schoolId: SCHOOL_ID, courseId: COURSE_ID, maxMarks: 100, passingMarks: 35, version: 1, sittingDate: '2027-01-06', startTime: '06:00', endTime: '09:00' };
    const dynamoDBClient = {
      getClient: jest.fn(async () => ({}) as any),
      getItem: jest.fn(async (_c: any, _t: string, key: string) => (key.startsWith('EXAM#') ? { status: 'draft', schoolId: SCHOOL_ID, ...exam } : existing)),
      updateItem: jest.fn(),
    } as any;
    const service = new ExamCoursesService(dynamoDBClient, {} as any, { check: async () => undefined } as never);
    await expect(service.updateExamCourse(EXAM_ID, 'ec', { sittingDate: null }, ctx))
      .rejects.toMatchObject({ response: { errorCode: 'PAPER_SITTING_INVALID' } });
  });
});

describe('ExamCoursesService.addExamCourse — default pass line (#1741)', () => {
  const course = { courseId: COURSE_ID, courseName: 'Science', courseCode: 'SCI', academicSubject: 'science', gradeLevels: ['2'] } as Course;
  const { passingMarks: _omit, ...noPass } = baseDto;

  async function saved(archetype: string | undefined, maxMarks: number) {
    const service = makeService({ gradeLevels: ['2'] }, course);
    (service as any).tenantMetadataReader = { getArchetype: async () => archetype };
    await service.addExamCourse(EXAM_ID, { ...noPass, maxMarks } as any, ctx);
    const put = ((service as any).dynamoDBClient.putItem as jest.Mock).mock.calls[0] as any[];
    return put[1].passingMarks as number;
  }

  it('PABSON papers default to the national 35%, scaled to the paper', async () => {
    expect(await saved('PABSON', 100)).toBe(35);
    expect(await saved('PABSON', 50)).toBe(18);
  });

  it('GENERIC follows its own archetype pass line; an unknown archetype falls back to 35%', async () => {
    expect(await saved('GENERIC', 100)).toBe(60);
    expect(await saved(undefined, 100)).toBe(35);
  });

  it('an explicit passingMarks is kept', async () => {
    const service = makeService({ gradeLevels: ['2'] }, course);
    await service.addExamCourse(EXAM_ID, { ...baseDto, passingMarks: 32 }, ctx);
    expect(((service as any).dynamoDBClient.putItem as jest.Mock).mock.calls[0][1]).toMatchObject({ passingMarks: 32 });
  });
});

describe('ExamCoursesService.addExamCourse — duplicate paper (#1869)', () => {
  const course = { courseId: COURSE_ID, courseName: 'Mathematics', courseCode: 'M', academicSubject: 'mathematics', gradeLevels: ['2'] } as Course;

  it('refuses the same course twice', async () => {
    const service = makeService({ gradeLevels: ['2'] }, course, [{ courseId: COURSE_ID }]);
    await expect(service.addExamCourse(EXAM_ID, baseDto, ctx)).rejects.toMatchObject({ response: { errorCode: 'EXAM_COURSE_DUPLICATE' } });
  });

  it('allows it again after the earlier paper was removed', async () => {
    const service = makeService({ gradeLevels: ['2'] }, course, [{ courseId: COURSE_ID, isActive: false }]);
    await expect(service.addExamCourse(EXAM_ID, baseDto, ctx)).resolves.toBeDefined();
  });
});

describe('ExamCoursesService.addExamCourse — schedule warnings (#1869)', () => {
  const course = { courseId: COURSE_ID, courseName: 'Mathematics', courseCode: 'M', academicSubject: 'mathematics', gradeLevels: ['2'] } as Course;
  const exam = { gradeLevels: ['2'], startDate: '2027-01-01', endDate: '2027-01-31' } as Partial<Exam>;
  const day = (extra: object) => ({ getShiftDay: jest.fn(async () => ({ isInstructionalDay: true, bell: { periods: [{ startTime: '08:00', endTime: '15:00' }] }, gradeBells: [], ...extra })) });
  const sitting = { ...baseDto, sittingDate: '2027-01-09', startTime: '09:00', endTime: '11:00' };

  it('returns warnings, never an error, for a holiday, an overlap and hours outside the shift', async () => {
    const other = { courseId: 'other-course', courseName: 'Science', sittingDate: '2027-01-09', startTime: '10:00', endTime: '12:00' };
    const service = makeService(exam, course, [other], day({ isInstructionalDay: false, bell: { periods: [{ startTime: '10:30', endTime: '15:00' }] } }));
    const out: any = await service.addExamCourse(EXAM_ID, sitting, ctx);
    expect(out.warnings.map((w: any) => w.code)).toEqual(['PAPER_OVERLAP', 'PAPER_NOT_SCHOOL_DAY', 'PAPER_OUTSIDE_SHIFT_HOURS']);
  });

  it('has no warnings key on a clean sitting, and survives a failed calendar lookup', async () => {
    const clean: any = await makeService(exam, course, [], day({})).addExamCourse(EXAM_ID, sitting, ctx);
    expect(clean.warnings).toBeUndefined();
    const failing = { getShiftDay: jest.fn(async () => { throw new Error('identity down'); }) };
    const out: any = await makeService(exam, course, [], failing).addExamCourse(EXAM_ID, sitting, ctx);
    expect(out.warnings).toBeUndefined();
    expect(out.examCourseId).toBeDefined();
  });

  it('checks a paper against its own course grade shift, not the union of the exam grades (#1921)', async () => {
    const shifts = day({ bell: null, gradeBells: [
      { gradeLevels: ['4', '5', '6', '7', '8'], bell: { periods: [{ startTime: '05:45', endTime: '10:30' }] } },
      { gradeLevels: ['1', '2', '3'], bell: { periods: [{ startTime: '11:45', endTime: '16:15' }] } },
    ] });
    const wide = { gradeLevels: ['1', '2', '3', '4', '5', '6', '7', '8'], startDate: '2027-01-01', endDate: '2027-01-31' } as Partial<Exam>;
    const grade5 = { ...course, gradeLevels: ['5'] } as Course;
    const late = { ...baseDto, sittingDate: '2027-01-09', startTime: '10:15', endTime: '10:45' };
    const out: any = await makeService(wide, grade5, [], shifts).addExamCourse(EXAM_ID, late, ctx);
    expect(out.warnings.map((w: any) => w.code)).toEqual(['PAPER_OUTSIDE_SHIFT_HOURS']);
    const grade2 = { ...course, gradeLevels: ['2'] } as Course;
    const ok: any = await makeService(wide, grade2, [], shifts).addExamCourse(EXAM_ID, { ...late, startTime: '12:00', endTime: '13:00' }, ctx);
    expect(ok.warnings).toBeUndefined();
  });

  it('does not flag same-time papers for different grade bands, but flags a shared grade (#1925)', async () => {
    const wide = { gradeLevels: ['4', '5', '6', '7', '8'], startDate: '2027-01-01', endDate: '2027-01-31' } as Partial<Exam>;
    const eng45 = { ...course, courseId: 'eng45', gradeLevels: ['4', '5'] } as Course;
    const sameTime = { ...baseDto, sittingDate: '2027-01-09', startTime: '09:00', endTime: '09:45' };
    const mk = (id: string) => ({ examCourseId: id, courseId: id, courseName: 'English', sittingDate: '2027-01-09', startTime: '09:00', endTime: '09:45' });
    const service = makeService(wide, eng45, [mk('eng67'), mk('eng8')], day({}));
    const dyn = (service as any).dynamoDBClient;
    const real = dyn.getItem;
    dyn.getItem = jest.fn(async (...a: any[]) => {
      const key = JSON.stringify(a);
      if (key.includes('eng67')) return { gradeLevels: ['6', '7'] };
      if (key.includes('eng8')) return { gradeLevels: ['8'] };
      return real(...a);
    });
    const none: any = await service.addExamCourse(EXAM_ID, sameTime, ctx);
    expect(none.warnings).toBeUndefined();
    const shared = makeService(wide, eng45, [mk('eng5')], day({}));
    const d2 = (shared as any).dynamoDBClient;
    const r2 = d2.getItem;
    d2.getItem = jest.fn(async (...a: any[]) => (JSON.stringify(a).includes('eng5') ? { gradeLevels: ['5'] } : r2(...a)));
    const flagged: any = await shared.addExamCourse(EXAM_ID, sameTime, ctx);
    expect(flagged.warnings.map((w: any) => w.code)).toEqual(['PAPER_OVERLAP']);
  });
});
