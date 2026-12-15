/**
 * Unit tests for A3: `?schoolId=` consistency on exam write routes.
 *
 * Covers:
 *   - `exam-courses` write routes (`POST`, `PATCH`, `DELETE`) accept/tolerate
 *     optional `?schoolId=` without 400s (both when supplied and when omitted
 *     by TenantAdmin), and reject cross-school `?schoolId=` mismatch cleanly.
 *   - `exam-scores` routes reject missing `?schoolId=` with a clear 400 error
 *     explicitly naming `?schoolId=`.
 *   - `PermissionGuard` remains strict on `exam-scores` and names `?schoolId=`
 *     when missing for non-TenantAdmin callers.
 */
import { BadRequestException, ExecutionContext, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ExamCoursesController } from './exam-courses.controller';
import { ExamCoursesService } from './exam-courses.service';
import { ExamScoresController } from './exam-scores.controller';
import { PermissionGuard } from '../common/guards/permission.guard';

jest.mock('@app/logger', () => ({
  AuditLoggerService: jest.fn().mockImplementation(() => ({
    logPermissionDenied: jest.fn(),
  })),
}));

const TENANT_ID = '11111111-1111-1111-1111-111111111111';
const SCHOOL_A = '22222222-2222-2222-2222-222222222222';
const SCHOOL_B = '99999999-9999-9999-9999-999999999999';
const EXAM_ID = '33333333-3333-3333-3333-333333333333';
const EXAM_COURSE_ID = '44444444-4444-4444-4444-444444444444';
const COURSE_ID = '55555555-5555-5555-5555-555555555555';
const SCORE_ID = '66666666-6666-6666-6666-666666666666';

const tenantAdmin = {
  userId: 'admin-1',
  tenantId: TENANT_ID,
  email: 'admin@example.com',
  emailVerified: true,
  globalRole: 'TenantAdmin',
} as any;

const standardUser = {
  userId: 'teacher-1',
  tenantId: TENANT_ID,
  email: 'teacher@example.com',
  emailVerified: true,
  globalRole: 'StandardUser',
} as any;

const req = { headers: { authorization: 'Bearer jwt' } } as any;

describe('A3 — ?schoolId= contract on exam-courses and exam-scores', () => {
  describe('ExamCoursesController + ExamCoursesService optional ?schoolId=', () => {
    function buildExamCourses() {
      const existingCourse = {
        tenantId: TENANT_ID,
        entityKey: `EXAM_COURSE#${EXAM_ID}#${EXAM_COURSE_ID}`,
        entityType: 'EXAM_COURSE',
        examCourseId: EXAM_COURSE_ID,
        examId: EXAM_ID,
        schoolId: SCHOOL_A,
        courseId: COURSE_ID,
        courseName: 'Mathematics',
        courseCode: 'MATH',
        academicSubject: 'mathematics',
        maxMarks: 100,
        passingMarks: 32,
        version: 1,
        createdAt: '2026-01-01T00:00:00Z',
        createdBy: 'admin-1',
        updatedAt: '2026-01-01T00:00:00Z',
        updatedBy: 'admin-1',
      };
      const exam = {
        tenantId: TENANT_ID,
        entityKey: `EXAM#${SCHOOL_A}#${EXAM_ID}`,
        entityType: 'EXAM',
        examId: EXAM_ID,
        schoolId: SCHOOL_A,
        status: 'draft',
        isActive: true,
      };
      const course = {
        courseId: COURSE_ID,
        courseName: 'Mathematics',
        courseCode: 'MATH',
        academicSubject: 'mathematics',
      };
      const ddb: any = {
        getClient: jest.fn().mockResolvedValue({}),
        getItem: jest.fn(async (_c: any, _t: string, key: string) => {
          if (key.startsWith('EXAM_COURSE#')) return existingCourse;
          if (key.startsWith('EXAM#')) return exam;
          if (key.startsWith('COURSE#')) return course;
          return null;
        }),
        putItem: jest.fn().mockResolvedValue(undefined),
        queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
        updateItem: jest.fn().mockResolvedValue({ ...existingCourse, maxMarks: 80, version: 2 }),
        deleteItem: jest.fn().mockResolvedValue(undefined),
      };
      const events: any = {
        publishExamCourseAdded: jest.fn().mockResolvedValue(undefined),
        publishExamCourseUpdated: jest.fn().mockResolvedValue(undefined),
        publishExamCourseRemoved: jest.fn().mockResolvedValue(undefined),
      };
      const service = new ExamCoursesService(ddb, events, { check: async () => undefined } as never);
      const controller = new ExamCoursesController(service);
      return { controller, ddb };
    }

    it('POST /exams/:examId/courses tolerates optional ?schoolId= matching body.schoolId and omitted ?schoolId=', async () => {
      const { controller } = buildExamCourses();
      const dto = { schoolId: SCHOOL_A, courseId: COURSE_ID, maxMarks: 100, passingMarks: 32 } as any;

      await expect(controller.addExamCourse(EXAM_ID, dto, tenantAdmin, req, SCHOOL_A)).resolves.toMatchObject({
        schoolId: SCHOOL_A,
        courseId: COURSE_ID,
      });
      await expect(controller.addExamCourse(EXAM_ID, dto, tenantAdmin, req, undefined)).resolves.toMatchObject({
        schoolId: SCHOOL_A,
        courseId: COURSE_ID,
      });
    });

    it('PATCH /exams/:examId/courses/:id accepts optional ?schoolId= matching or omitted, and rejects wrong school', async () => {
      const { controller } = buildExamCourses();

      await expect(
        controller.updateExamCourse(EXAM_ID, EXAM_COURSE_ID, { maxMarks: 80 } as any, tenantAdmin, req, SCHOOL_A),
      ).resolves.toMatchObject({ maxMarks: 80 });

      await expect(
        controller.updateExamCourse(EXAM_ID, EXAM_COURSE_ID, { maxMarks: 80 } as any, tenantAdmin, req, undefined),
      ).resolves.toMatchObject({ maxMarks: 80 });

      await expect(
        controller.updateExamCourse(EXAM_ID, EXAM_COURSE_ID, { maxMarks: 80 } as any, tenantAdmin, req, SCHOOL_B),
      ).rejects.toThrow(NotFoundException);
    });

    it('DELETE /exams/:examId/courses/:id accepts optional ?schoolId= matching or omitted, and rejects wrong school', async () => {
      const { controller } = buildExamCourses();

      await expect(
        controller.removeExamCourse(EXAM_ID, EXAM_COURSE_ID, tenantAdmin, req, SCHOOL_A),
      ).resolves.toBeUndefined();

      await expect(
        controller.removeExamCourse(EXAM_ID, EXAM_COURSE_ID, tenantAdmin, req, undefined),
      ).resolves.toBeUndefined();

      await expect(
        controller.removeExamCourse(EXAM_ID, EXAM_COURSE_ID, tenantAdmin, req, SCHOOL_B),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('ExamScoresController + PermissionGuard strict ?schoolId= error', () => {
    it('ExamScoresController rejects missing ?schoolId= with a clear error naming ?schoolId=', async () => {
      const service = {
        recordScore: jest.fn(),
        recordBulk: jest.fn(),
        listScoresInSchool: jest.fn(),
        getScore: jest.fn(),
        updateScore: jest.fn(),
        deleteScore: jest.fn(),
      } as any;
      const controller = new ExamScoresController(service);

      await expect(
        controller.recordScore(EXAM_ID, '', { examCourseId: EXAM_COURSE_ID, enrollmentId: SCORE_ID, rawScore: 50 } as any, tenantAdmin, req),
      ).rejects.toThrow(/\?schoolId=/);

      await expect(
        controller.recordBulk(EXAM_ID, '', { correlationId: SCORE_ID, scores: [] } as any, tenantAdmin, req),
      ).rejects.toThrow(/\?schoolId=/);

      await expect(
        controller.updateScore(EXAM_ID, SCORE_ID, '', { rawScore: 60 } as any, tenantAdmin, req),
      ).rejects.toThrow(/\?schoolId=/);

      await expect(
        controller.deleteScore(EXAM_ID, SCORE_ID, '', tenantAdmin, req),
      ).rejects.toThrow(/\?schoolId=/);
    });

    it('PermissionGuard rejects missing ?schoolId= on exam-scores with 400 naming ?schoolId=', async () => {
      const reflector = new Reflector();
      jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({
        resource: 'exam-scores',
        action: 'enter',
      });
      const identityClient: any = { checkPermission: jest.fn().mockResolvedValue({ allowed: true }) };
      const guard = new PermissionGuard(reflector, identityClient);

      const makeCtx = (query: Record<string, string>, body: Record<string, string> = {}): ExecutionContext =>
        ({
          switchToHttp: () => ({
            getRequest: () => ({
              user: standardUser,
              params: { examId: EXAM_ID },
              query,
              body,
              path: `/academics/exams/${EXAM_ID}/scores`,
              method: 'POST',
              headers: { authorization: 'Bearer jwt' },
            }),
          }),
          getHandler: () => jest.fn(),
          getClass: () => jest.fn(),
        }) as unknown as ExecutionContext;

      await expect(guard.canActivate(makeCtx({}))).rejects.toThrow(BadRequestException);
      await expect(guard.canActivate(makeCtx({}))).rejects.toThrow(/\?schoolId=/);

      // Providing ?schoolId= passes guard and checks permission for that school
      await expect(guard.canActivate(makeCtx({ schoolId: SCHOOL_A }))).resolves.toBe(true);
      expect(identityClient.checkPermission).toHaveBeenCalledWith(
        standardUser.userId,
        'exam-scores',
        'enter',
        SCHOOL_A,
        expect.any(Object),
      );

      // Conflicting ?schoolId= vs body.schoolId is rejected with SCHOOL_ID_MISMATCH
      await expect(guard.canActivate(makeCtx({ schoolId: SCHOOL_A }, { schoolId: SCHOOL_B }))).rejects.toMatchObject({
        response: { code: 'SCHOOL_ID_MISMATCH' },
      });
    });
  });
});
