import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import type { ExamPaperProgressDto, ExamSummaryResponseDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { GSIKeyBuilder, EntityKeyBuilder, RequestContext } from '../common/entities/base.entity';
import type { Exam } from '../common/entities/exam.entity';
import type { ExamCourse } from '../common/entities/exam-course.entity';
import type { ExamScore } from '../common/entities/exam-score.entity';
import type { Enrollment } from '../common/entities/enrollment.entity';
import type { Course } from '../common/entities/course.entity';
import type { ResultCard } from '../common/entities/result-card.entity';
import { buildExamTimetable, type ExamTimetableDto } from './exam-timetable';

export interface ExamProgress {
  scope: 'school' | 'mine';
  papers: ExamPaperProgressDto[];
  papersMarked: number;
  marksExpected: number;
  marksEntered: number;
  marksLeft: number;
}

const ACTIVE_ENROLLMENT = new Set(['active', 'enrolled']);

/**
 * How many marks an exam still needs. A paper expects one mark (or a
 * not-taking flag) from each active enrollment of the exam's year whose grade
 * the exam and the paper's course both cover; a teacher is measured only on
 * the students of their own sections of that course.
 */
@Injectable()
export class ExamProgressService {
  private readonly logger = new Logger(ExamProgressService.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
  ) {}

  /** B12 (#1869) — the exam as a day-by-day timetable with advice on overlaps and heavy days. Read-only. */
  async timetable(examId: string, schoolId: string, context: RequestContext): Promise<ExamTimetableDto> {
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const exam = await this.ddb.getItem<Exam>(client, context.tenantId, EntityKeyBuilder.exam(schoolId, examId));
    if (!exam || exam.isActive === false) {
      throw new NotFoundException({ errorCode: 'EXAM_NOT_FOUND', message: `Exam ${examId} not found in school ${schoolId}` });
    }
    const rows = (await this.every<ExamCourse & { isActive?: boolean }>(client, 'GSI2', `exam#${examId}`, 'course#')).filter((c) => c.isActive !== false);
    const cache = new Map<string, Course | null>();
    const examGrades = exam.gradeLevels ?? [];
    const papers = [];
    for (const ec of rows) {
      const course = await this.course(client, context.tenantId, schoolId, ec.courseId, cache);
      const courseGrades = course?.gradeLevels ?? [];
      papers.push({
        examCourseId: ec.examCourseId,
        courseId: ec.courseId,
        courseName: ec.courseName,
        courseCode: ec.courseCode,
        sittingDate: ec.sittingDate,
        startTime: ec.startTime,
        endTime: ec.endTime,
        gradeLevels: examGrades.filter((g) => courseGrades.length === 0 || courseGrades.includes(g)),
      });
    }
    return buildExamTimetable(exam, papers);
  }

  async summary(examId: string, schoolId: string, context: RequestContext): Promise<ExamSummaryResponseDto> {
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const exam = await this.ddb.getItem<Exam>(client, context.tenantId, EntityKeyBuilder.exam(schoolId, examId));
    if (!exam || exam.isActive === false) {
      throw new NotFoundException({ errorCode: 'EXAM_NOT_FOUND', message: `Exam ${examId} not found in school ${schoolId}` });
    }
    const progress = await this.progress(client, context, exam, new Map());
    const cards = await this.cardCounts(client, examId);
    return {
      examId,
      schoolId,
      status: exam.status,
      papersTotal: progress.papers.length,
      papersMarked: progress.papersMarked,
      marksExpected: progress.marksExpected,
      marksEntered: progress.marksEntered,
      marksLeft: progress.marksLeft,
      scope: progress.scope,
      papers: progress.papers,
      ...(cards && { resultCards: cards }),
    };
  }

  /** Marks still missing for the whole school (not the caller's own classes); null when the caller sees only part of it. */
  async schoolMarksLeft(context: RequestContext, exam: Exam): Promise<number | null> {
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const progress = await this.progress(client, context, exam, new Map());
    return progress.scope === 'school' ? progress.marksLeft : null;
  }

  /** Progress for several exams of one school, a few at a time; an exam that fails is left out. */
  async progressByExam(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    exams: Exam[],
  ): Promise<Map<string, ExamProgress>> {
    const out = new Map<string, ExamProgress>();
    const courseCache = new Map<string, Course | null>();
    for (let i = 0; i < exams.length; i += 3) {
      await Promise.all(exams.slice(i, i + 3).map(async (exam) => {
        try {
          out.set(exam.examId, await this.progress(client, context, exam, courseCache));
        } catch (err) {
          this.logger.warn(`progress of exam ${exam.examId} unavailable: ${(err as Error).message}`);
        }
      }));
    }
    return out;
  }

  private async progress(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    exam: Exam,
    courseCache: Map<string, Course | null>,
  ): Promise<ExamProgress> {
    const { schoolId, examId } = exam;
    const tenantId = context.tenantId;
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const mine = scope.type === 'section';

    const [examCourses, scores, enrollments] = await Promise.all([
      this.every<ExamCourse & { isActive?: boolean }>(client, 'GSI2', `exam#${examId}`, 'course#'),
      this.every<ExamScore>(client, 'GSI1', `tenant#${tenantId}#school#${schoolId}`, `exam-score#${examId}#`),
      this.every<Enrollment>(client, 'GSI1', GSIKeyBuilder.schoolScope(tenantId, schoolId), `ENROLLMENT#${exam.academicYearId}#`),
    ]);
    const live = examCourses.filter((c) => c.isActive !== false);
    const enteredBy = new Map<string, Set<string>>();
    for (const s of scores) {
      if (s.isActive === false) continue;
      const set = enteredBy.get(s.examCourseId) ?? new Set<string>();
      set.add(s.studentId);
      enteredBy.set(s.examCourseId, set);
    }
    const active = enrollments.filter((e) => ACTIVE_ENROLLMENT.has(e.status));
    const examGrades = new Set(exam.gradeLevels ?? []);
    // A teacher's classrooms can hold grades the exam is not for.
    const otherGrades = new Set(examGrades.size === 0 ? [] : active.filter((e) => !examGrades.has(e.gradeLevel)).map((e) => e.studentId));
    for (const e of active) if (examGrades.has(e.gradeLevel)) otherGrades.delete(e.studentId);

    const papers: ExamPaperProgressDto[] = [];
    for (const ec of live) {
      let students: Set<string>;
      if (mine) {
        students = new Set();
        for (const sec of scope.sections ?? []) {
          if (sec.courseId === ec.courseId) for (const id of sec.studentIds) if (!otherGrades.has(id)) students.add(id);
        }
        if (students.size === 0) continue;
      } else {
        const course = await this.course(client, tenantId, schoolId, ec.courseId, courseCache);
        const courseGrades = new Set(course?.gradeLevels ?? []);
        students = new Set(
          active
            .filter((e) => (examGrades.size === 0 || examGrades.has(e.gradeLevel)) && (courseGrades.size === 0 || courseGrades.has(e.gradeLevel)))
            .map((e) => e.studentId),
        );
      }
      const entered = enteredBy.get(ec.examCourseId) ?? new Set<string>();
      const done = [...students].filter((id) => entered.has(id)).length;
      const left = students.size - done;
      papers.push({
        examCourseId: ec.examCourseId,
        courseId: ec.courseId,
        courseName: ec.courseName,
        expected: students.size,
        entered: done,
        marksLeft: left,
        marked: students.size > 0 ? left === 0 : entered.size > 0,
      });
    }
    return {
      scope: mine ? 'mine' : 'school',
      papers,
      papersMarked: papers.filter((p) => p.marked).length,
      marksExpected: papers.reduce((n, p) => n + p.expected, 0),
      marksEntered: papers.reduce((n, p) => n + p.entered, 0),
      marksLeft: papers.reduce((n, p) => n + p.marksLeft, 0),
    };
  }

  private async course(
    client: DynamoDBDocumentClient,
    tenantId: string,
    schoolId: string,
    courseId: string,
    cache: Map<string, Course | null>,
  ): Promise<Course | null> {
    if (!cache.has(courseId)) {
      cache.set(courseId, await this.ddb.getItem<Course>(client, tenantId, EntityKeyBuilder.course(schoolId, courseId)));
    }
    return cache.get(courseId) ?? null;
  }

  private async cardCounts(client: DynamoDBDocumentClient, examId: string): Promise<{ draft: number; published: number } | undefined> {
    try {
      const rows = await this.every<Pick<ResultCard, 'status' | 'isActive'>>(client, 'GSI3', `exam#${examId}`, 'result-card#');
      const live = rows.filter((r) => r.isActive !== false);
      return {
        draft: live.filter((r) => r.status === 'draft').length,
        published: live.filter((r) => r.status === 'published').length,
      };
    } catch (err) {
      this.logger.warn(`result cards of exam ${examId} unavailable: ${(err as Error).message}`);
      return undefined;
    }
  }

  private every<T>(client: DynamoDBDocumentClient, index: string, pk: string, skPrefix: string): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.ddb.queryGSI<T>(
        client, index, pk, skPrefix, 'begins_with', undefined, undefined, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }
}
