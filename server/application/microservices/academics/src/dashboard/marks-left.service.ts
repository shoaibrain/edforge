/**
 * #1612 — marks still to enter, per classroom, for the year's open exams:
 * `GET /academics/dashboard/overview?include=marksLeft` (flag
 * `acadClassroomMarksLeft`). Read-only; nothing in exams, grades or results
 * changes.
 *
 * A classroom expects one mark (or a not-taking flag) per student on its
 * active roster for every open exam that has a paper for the classroom's
 * course, counting only students whose active year enrollment is in one of
 * the exam's grades. That is the per-classroom form of
 * `ExamProgressService`'s school count. A Teacher sees only the classrooms
 * they teach today.
 *
 * Request budget: the school's exams (every page), per open exam its papers
 * and its scores, the year's classrooms, the year's enrollments, and the
 * school's roster rows (or none for a Teacher, whose scope carries them).
 */
import { Injectable } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { DataScope } from '../common/services/data-scope.service';
import { GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Exam } from '../common/entities/exam.entity';
import type { ExamCourse } from '../common/entities/exam-course.entity';
import type { ExamScore } from '../common/entities/exam-score.entity';
import type { Enrollment } from '../common/entities/enrollment.entity';
import type { CourseSection } from '../common/entities/course.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import type { DashboardMarksLeft, DashboardMarksLeftRow } from './dashboard.dto';

const OPEN_EXAM = new Set(['scheduled', 'in_progress', 'closed']);
const ACTIVE_ENROLLMENT = new Set(['active', 'enrolled']);

export interface MarksLeftInputs {
  exams: ReadonlyArray<Pick<Exam, 'examId' | 'examName' | 'status' | 'gradeLevels'>>;
  papersByExam: ReadonlyMap<string, ReadonlyArray<Pick<ExamCourse, 'examCourseId' | 'courseId'>>>;
  scoresByExam: ReadonlyMap<string, ReadonlyArray<Pick<ExamScore, 'examCourseId' | 'studentId' | 'isActive'>>>;
  sections: ReadonlyArray<Pick<CourseSection, 'sectionId' | 'sectionName' | 'courseId' | 'courseName' | 'gradeLevel' | 'primaryTeacherId' | 'primaryTeacherName'>>;
  rosters: ReadonlyMap<string, readonly string[]>;
  /** studentId → grade of the active year enrollment. */
  gradeOf: ReadonlyMap<string, string>;
}

export function computeMarksLeft(input: MarksLeftInputs): DashboardMarksLeft {
  const rows: DashboardMarksLeftRow[] = [];
  for (const exam of input.exams) {
    const grades = new Set(exam.gradeLevels ?? []);
    const entered = new Map<string, Set<string>>();
    for (const s of input.scoresByExam.get(exam.examId) ?? []) {
      if (s.isActive === false) continue;
      const set = entered.get(s.examCourseId) ?? new Set<string>();
      set.add(s.studentId);
      entered.set(s.examCourseId, set);
    }
    for (const paper of input.papersByExam.get(exam.examId) ?? []) {
      for (const section of input.sections) {
        if (!section.courseId || section.courseId !== paper.courseId) continue;
        const students = (input.rosters.get(section.sectionId) ?? []).filter((id) => {
          const grade = input.gradeOf.get(id);
          return grade !== undefined && (grades.size === 0 || grades.has(grade));
        });
        if (students.length === 0) continue;
        const done = entered.get(paper.examCourseId);
        const enteredCount = done ? students.filter((id) => done.has(id)).length : 0;
        rows.push({
          examId: exam.examId,
          examName: exam.examName,
          examStatus: exam.status,
          examCourseId: paper.examCourseId,
          sectionId: section.sectionId,
          ...(section.sectionName && { sectionName: section.sectionName }),
          courseId: section.courseId,
          ...(section.courseName && { courseName: section.courseName }),
          ...(section.gradeLevel && { gradeLevel: section.gradeLevel }),
          ...(section.primaryTeacherId && { primaryTeacherId: section.primaryTeacherId }),
          ...(section.primaryTeacherName && { primaryTeacherName: section.primaryTeacherName }),
          expected: students.length,
          entered: enteredCount,
          marksLeft: students.length - enteredCount,
        });
      }
    }
  }
  rows.sort((a, b) => b.marksLeft - a.marksLeft || a.sectionId.localeCompare(b.sectionId) || a.examId.localeCompare(b.examId));
  return {
    examIds: input.exams.map((e) => e.examId),
    total: rows.reduce((n, r) => n + r.marksLeft, 0),
    sections: rows,
  };
}

@Injectable()
export class MarksLeftService {
  constructor(private readonly ddb: DynamoDBClientService) {}

  async marksLeft(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    schoolId: string,
    academicYearId: string,
    scope: DataScope,
  ): Promise<DashboardMarksLeft> {
    const schoolPk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const exams = (await this.every<Exam>(client, 'GSI1', `tenant#${context.tenantId}#school#${schoolId}`, 'exam#'))
      .filter((e) => e.isActive !== false && e.academicYearId === academicYearId && OPEN_EXAM.has(e.status));
    if (exams.length === 0) return { examIds: [], total: 0, sections: [] };

    const mine = scope.type === 'section';
    const [perExam, sections, enrollments, rosterRows] = await Promise.all([
      Promise.all(exams.map(async (exam) => {
        const [papers, scores] = await Promise.all([
          this.every<ExamCourse & { isActive?: boolean }>(client, 'GSI2', `exam#${exam.examId}`, 'course#'),
          this.every<ExamScore>(client, 'GSI1', `tenant#${context.tenantId}#school#${schoolId}`, `exam-score#${exam.examId}#`),
        ]);
        return { examId: exam.examId, papers: papers.filter((p) => p.isActive !== false), scores };
      })),
      this.every<CourseSection>(client, 'GSI1', schoolPk, 'SECTION#'),
      this.every<Enrollment>(client, 'GSI1', schoolPk, `ENROLLMENT#${academicYearId}#`),
      mine ? Promise.resolve([] as SectionEnrollment[]) : this.every<SectionEnrollment>(client, 'GSI1', schoolPk, 'SEC_ENROLL#'),
    ]);

    const inScope = new Set(mine ? scope.sectionIds ?? [] : []);
    const liveSections = sections.filter((s) =>
      (s.entityType ?? 'SECTION') === 'SECTION'
      && (s.isActive === true || (s.isActive as unknown) === 'true')
      && s.academicYearId === academicYearId
      && (!mine || inScope.has(s.sectionId)));

    const rosters = new Map<string, string[]>();
    if (mine) {
      for (const sec of scope.sections ?? []) rosters.set(sec.sectionId, [...sec.studentIds]);
    } else {
      const wanted = new Set(liveSections.map((s) => s.sectionId));
      for (const r of rosterRows) {
        if (r.isActive !== true || !wanted.has(r.sectionId)) continue;
        const list = rosters.get(r.sectionId) ?? [];
        list.push(r.studentId);
        rosters.set(r.sectionId, list);
      }
    }

    const gradeOf = new Map<string, string>();
    for (const e of enrollments) {
      if (ACTIVE_ENROLLMENT.has(e.status) && e.gradeLevel) gradeOf.set(e.studentId, e.gradeLevel);
    }

    return computeMarksLeft({
      exams,
      papersByExam: new Map(perExam.map((p) => [p.examId, p.papers])),
      scoresByExam: new Map(perExam.map((p) => [p.examId, p.scores])),
      sections: liveSections,
      rosters,
      gradeOf,
    });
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
