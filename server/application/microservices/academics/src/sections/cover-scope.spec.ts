/**
 * #2392 — cover scope. A substitute who accepted a cover holds that one
 * classroom for attendance and classwork, on the cover day only, through
 * `coverScope`. The general section scope (`resolveScope`), which grades,
 * gradebook, assessments, exams, results, student records and the lesson log
 * read, never includes it.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { DataScopeService, coverScope } from '../common/services/data-scope.service';
import { SectionStaffAuthorityService } from '../common/services/section-staff-authority.service';
import type { RequestContext } from '../common/entities';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { CoverKeys } from './cover-offer.entity';
import { GradesService } from '../grades/grades.service';
import { StudentsService } from '../students/students.service';
import { ExamScoresService } from '../exams/exam-scores.service';

const SCHOOL = 'school-1';
const TODAY = '2026-12-23';
const ctx = { userId: 'user-1', tenantId: 'tenant-1', email: '', role: 'User', jwtToken: 't' } as RequestContext;
const noop = new Proxy({}, { get: () => async () => undefined });

type Row = Record<string, any>;
const section = (sectionId: string, staffId: string, courseId: string): Row => ({
  entityKey: EntityKeyBuilder.section(SCHOOL, sectionId), gsi1sk: `SECTION#${sectionId}`, entityType: 'SECTION',
  sectionId, schoolId: SCHOOL, courseId, isActive: true, staff: [{ staffId, classroomPosition: 'TeacherOfRecord' }],
});
const enrollment = (sectionId: string, studentId: string): Row => ({
  entityKey: `SEC_ENROLL#${sectionId}#${studentId}`, gsi1sk: `SEC_ENROLL#${sectionId}#${studentId}`, sectionId, studentId, isActive: true,
});
const link = (date: string, sectionId = 'covered'): Row => ({
  entityKey: `${CoverKeys.linkPrefix(SCHOOL, date, 'sub')}p1`, entityType: 'COVER_LINK', staffId: 'sub', sectionId, classPeriodId: 'p1',
});

function make(links: Row[] = [link(TODAY)], staffId = 'sub') {
  const rows: Row[] = [
    section('own', 'sub', 'course-own'),
    section('covered', 'x', 'course-cov'),
    section('other', 'y', 'course-other'),
    enrollment('own', 'stu-own'),
    enrollment('covered', 'stu-cov'),
    enrollment('other', 'stu-other'),
    { entityKey: EntityKeyBuilder.student('stu-cov'), studentId: 'stu-cov', primarySchoolId: SCHOOL, firstName: 'A', lastName: 'B' },
    ...links,
  ];
  const identityClient = {
    getUserRole: jest.fn().mockResolvedValue({ role: 'Teacher', staffId }),
    getTenantTimezone: jest.fn().mockResolvedValue('UTC'),
  };
  const dynamo = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'academics',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows.find((r) => r.entityKey === key) ?? null),
    queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, sk: string) => ({
      items: rows.filter((r) => typeof r.gsi1sk === 'string' && r.gsi1sk.startsWith(sk)), hasMore: false,
    })),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: rows.filter((r) => r.entityKey.startsWith(prefix)), hasMore: false })),
    putItem: jest.fn(),
    updateItem: jest.fn(),
    transactWrite: jest.fn(),
  };
  return { service: new DataScopeService(identityClient as never, dynamo as never), dynamo, identityClient };
}

function flags(cover: 'on' | 'off', extra: Record<string, string> = {}) {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadCoverOffers: cover, acadSectionWriteScope: 'enforce', acadExamScoreEnrollment: 'off', ...extra } });
}

function at(iso: string) {
  jest.useFakeTimers({ now: new Date(iso), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
}

beforeEach(() => at(`${TODAY}T06:00:00Z`));
afterEach(() => {
  delete process.env.CORE_FLAGS_JSON;
  jest.useRealTimers();
});

describe('cover scope (#2392)', () => {
  it('the general section scope never holds the covered classroom or its students', async () => {
    flags('on');
    const { service } = make();
    const scope = await service.resolveScope('user-1', SCHOOL, ctx);
    expect(scope.sectionIds).toEqual(['own']);
    expect(scope.studentIds).toEqual(['stu-own']);
    expect(service.isSectionInScope(scope, 'covered')).toBe(false);
    expect(service.isStudentInScope(scope, 'stu-cov')).toBe(false);
  });

  it('cover day: the one covered classroom and its students join, for that day', async () => {
    flags('on');
    const { service } = make();
    const base = await service.resolveScope('user-1', SCHOOL, ctx);
    const covered = await coverScope(service, base, SCHOOL, 'covered', ctx, TODAY);
    expect(covered.sectionIds).toEqual(['own', 'covered']);
    expect(covered.studentIds).toEqual(['stu-own', 'stu-cov']);
    expect(covered.coverDate).toBe(TODAY);
    // Another classroom, and the cached general scope, are untouched.
    expect(await coverScope(service, base, SCHOOL, 'other', ctx, TODAY)).toBe(base);
    expect((await service.resolveScope('user-1', SCHOOL, ctx)).sectionIds).toEqual(['own']);
  });

  it('an attendance date other than the cover day is refused', async () => {
    flags('on');
    const { service } = make();
    const base = await service.resolveScope('user-1', SCHOOL, ctx);
    expect(await coverScope(service, base, SCHOOL, 'covered', ctx, '2026-12-24')).toBe(base);
    expect(await coverScope(service, base, SCHOOL, 'covered', ctx, '2026-12-22')).toBe(base);
  });

  it('the next day the cover is gone', async () => {
    flags('on');
    at('2026-12-24T06:00:00Z');
    const { service } = make();
    const base = await service.resolveScope('user-1', SCHOOL, ctx);
    expect(await coverScope(service, base, SCHOOL, 'covered', ctx)).toBe(base);
    expect(await coverScope(service, base, SCHOOL, 'covered', ctx, '2026-12-24')).toBe(base);
    await expect(service.checkSectionWrite(SCHOOL, 'covered', ctx, 'classwork.createItem', undefined, true)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('classroom write check: admitted with cover on the cover day, refused for every other caller of the check', async () => {
    flags('on');
    const { service } = make();
    await expect(service.checkSectionWrite(SCHOOL, 'covered', ctx, 'classwork.createItem', undefined, true)).resolves.toBeUndefined();
    await expect(service.checkSectionWrite(SCHOOL, 'covered', ctx, 'sections.rollNumbers')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.checkSectionWrite(SCHOOL, 'other', ctx, 'classwork.createItem', undefined, true)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('switch off: no cover links are read and nothing is added', async () => {
    flags('off');
    const { service, dynamo } = make();
    const base = await service.resolveScope('user-1', SCHOOL, ctx);
    expect(await coverScope(service, base, SCHOOL, 'covered', ctx, TODAY)).toBe(base);
    await expect(service.checkSectionWrite(SCHOOL, 'covered', ctx, 'classwork.createItem', undefined, true)).rejects.toBeInstanceOf(ForbiddenException);
    expect(dynamo.query).not.toHaveBeenCalled();
  });

  it('a failed cover read adds nothing', async () => {
    flags('on');
    const { service, dynamo } = make();
    const base = await service.resolveScope('user-1', SCHOOL, ctx);
    dynamo.query.mockRejectedValueOnce(new Error('throttled'));
    expect(await coverScope(service, base, SCHOOL, 'covered', ctx, TODAY)).toBe(base);
  });

  describe('on the cover day, everything but attendance and classwork is refused', () => {
    beforeEach(() => flags('on'));

    it('grades: writing and reading the covered classroom\'s grades', async () => {
      const { service, dynamo } = make();
      const grades = new GradesService(dynamo as never, noop as never, noop as never, service, noop as never);
      await expect(grades.recordAssignmentGrade({
        schoolId: SCHOOL, sectionId: 'covered', studentId: 'stu-cov', courseId: 'course-cov', termId: 'term-1',
        assignment: { assignmentId: 'a1', earnedPoints: 5, possiblePoints: 10 },
      } as never, ctx)).rejects.toBeInstanceOf(ForbiddenException);
      expect((await grades.listSectionGrades('covered', SCHOOL, ctx)).items).toEqual([]);
      expect(dynamo.putItem).not.toHaveBeenCalled();
    });

    it('student record: a covered-only student is not found', async () => {
      const { service, dynamo, identityClient } = make();
      const students = new StudentsService(dynamo as never, noop as never, identityClient as never, noop as never, service, noop as never, noop as never, noop as never, noop as never);
      await expect(students.getStudent('stu-cov', ctx, SCHOOL)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('exam scores: writing and reading a covered student\'s paper', async () => {
      const { service } = make();
      const paper = { examCourseId: 'ec', examId: 'ex', schoolId: SCHOOL, courseId: 'course-cov', maxMarks: 100 };
      const ddb = {
        getClient: jest.fn().mockResolvedValue({}),
        getTableName: () => 'academics',
        getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.startsWith('EXAM_COURSE#') ? paper
          : { examId: 'ex', schoolId: SCHOOL, status: 'in_progress', academicYearId: 'ay', termId: 'tm' })),
        queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, sk: string) => {
          if (sk === 'ENROLLMENT#ay#') return { items: [{ enrollmentId: 'e1', studentId: 'stu-cov', academicYearId: 'ay' }] };
          if (sk === 'course#') return { items: [paper] };
          if (sk.startsWith('exam-score#')) {
            return { items: [{ entityKey: 'EXAM_SCORE#ex#s1', examScoreId: 's1', examId: 'ex', examCourseId: 'ec', enrollmentId: 'e1', schoolId: SCHOOL, studentId: 'stu-cov', rawScore: 10, status: 'entered', version: 1 }] };
          }
          return { items: [] };
        }),
        putItem: jest.fn(),
        updateItem: jest.fn(),
        transactWrite: jest.fn(),
      };
      const scores = new ExamScoresService(ddb as never, noop as never, service);
      await expect(scores.recordScore('ex', SCHOOL, { examCourseId: 'ec', enrollmentId: 'e1', rawScore: 42 } as never, ctx))
        .rejects.toMatchObject({ response: { errorCode: expect.stringMatching(/SCOPE/) } });
      expect((await scores.listScoresInSchool('ex', SCHOOL, ctx, { examCourseId: 'ec' }, 50)).items).toEqual([]);
      // Control: the class's own teacher reads the same paper.
      const own = new ExamScoresService(ddb as never, noop as never, make([], 'x').service);
      expect((await own.listScoresInSchool('ex', SCHOOL, ctx, { examCourseId: 'ec' }, 50)).items).toHaveLength(1);
      expect(ddb.putItem).not.toHaveBeenCalled();
      expect(ddb.updateItem).not.toHaveBeenCalled();
    });

    it('the classroom-staff grant honours a cover on classwork and section attendance routes only', async () => {
      const { dynamo, identityClient } = make();
      (identityClient as Record<string, unknown>).getOwnStaffId = jest.fn().mockResolvedValue({ staffId: 'sub' });
      process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadCoverOffers: 'on', acadSectionStaffWrite: 'enforce' } });
      const authority = new SectionStaffAuthorityService(identityClient as never, dynamo as never);
      const grants = (route: string, sectionId = 'covered') => authority.grants(ctx, { schoolId: SCHOOL, sectionId, route });
      expect(await grants('ClassworkController.createItem')).toBe(true);
      expect(await grants('ClassworkAttachmentsController.upload')).toBe(true);
      expect(await grants('SectionAttendanceController.recordBulkSectionAttendance')).toBe(true);
      for (const route of ['GradesController.recordGrade', 'GradesController.recordBulkGrades', 'LessonLogController.create', 'DiaryController.create']) {
        expect(await grants(route)).toBe(false);
      }
      expect(await grants('ClassworkController.createItem', 'other')).toBe(false);
      at('2026-12-24T06:00:00Z');
      expect(await grants('ClassworkController.createItem')).toBe(false);
    });

    it('only section attendance and classwork read the cover scope', () => {
      const root = join(__dirname, '..');
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const name of readdirSync(dir)) {
          const path = join(dir, name);
          if (statSync(path).isDirectory()) walk(path);
          else if (name.endsWith('.ts') && !name.endsWith('.spec.ts')) files.push(path);
        }
      };
      walk(root);
      const readers = files
        .filter((f) => /\bcoverScope\(|\.withCover\(|checkSectionWrite\([^;]*,\s*true\s*\)/.test(readFileSync(f, 'utf8')))
        .map((f) => relative(root, f))
        .sort();
      expect(readers).toEqual([
        'classwork/classwork-attachments.service.ts',
        'classwork/classwork.service.ts',
        'common/services/data-scope.service.ts',
        'section-attendance/section-attendance.service.ts',
      ]);
      // Cover links themselves: their own entity, the timetable's display, the two grants above.
      const linkReaders = files.filter((f) => /\breadCoverLinks\(/.test(readFileSync(f, 'utf8'))).map((f) => relative(root, f)).sort();
      expect(linkReaders).toEqual([
        'common/services/data-scope.service.ts',
        'common/services/section-staff-authority.service.ts',
        'sections/cover-offer.entity.ts',
        'sections/section-timetable.service.ts',
      ]);
    });
  });
});
