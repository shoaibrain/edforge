import { Injectable, Logger } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, queryEveryPage } from '@app/common-utils';
import type { StandardsCoverageQueryDto, StandardsCoverageResponseDto } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { RequestContext } from '../common/entities/base.entity';
import type { Course, CourseSection } from '../common/entities/course.entity';
import type { ClassworkItem } from '../common/entities/classwork.entity';
import type { Exam } from '../common/entities/exam.entity';
import type { ExamCourse } from '../common/entities/exam-course.entity';
import { isExamTombstoned } from '../exams/exam-state-machine';
import { LearningStandardsService, MAX_STANDARD_DEPTH, type LearningStandardEntity } from './learning-standards.service';
import { normalise } from './standards-common';

type Row = StandardsCoverageResponseDto['courses'][number];

/**
 * ACAD-8.B06 (#1255.6) — what each course plans to cover (outcomes under its
 * aligned standards that apply to the grade) and what the year's tagged items
 * have assessed. Every page of courses, sections, classwork, exams and exam
 * papers is read; a draft classwork item or a deleted exam is not evidence.
 */
@Injectable()
export class StandardsCoverageService {
  private readonly logger = new Logger(StandardsCoverageService.name);

  constructor(private readonly dynamoDBClient: DynamoDBClientService, private readonly learningStandards: LearningStandardsService) {}

  async coverage(query: StandardsCoverageQueryDto, context: RequestContext): Promise<StandardsCoverageResponseDto> {
    const { schoolId, academicYearId } = query;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const grade = query.gradeLevel && normalise(query.gradeLevel);
    const courses = (await this.all<Course>(client, context, `COURSE#${schoolId}#`)).filter((c) =>
      c.entityType === 'COURSE' && c.isActive !== false && (!query.courseId || c.courseId === query.courseId)
      && (c.learningStandardIds?.length ?? 0) > 0
      && (!grade || (c.gradeLevels ?? []).some((g) => normalise(g) === grade)));
    if (!courses.length) return { schoolId, academicYearId, courses: [] };

    const catalogue = await this.learningStandards.all(client, schoolId, context);
    const byId = new Map(catalogue.map((s) => [s.learningStandardId, s]));
    const children = new Map<string, string[]>();
    for (const s of catalogue) {
      if (s.parentLearningStandardId) children.set(s.parentLearningStandardId, [...(children.get(s.parentLearningStandardId) ?? []), s.learningStandardId]);
    }
    const outcomesUnder = (ids: string[]): LearningStandardEntity[] => {
      const out = new Map<string, LearningStandardEntity>();
      const walk = (id: string, depth: number) => {
        const s = byId.get(id);
        if (!s || depth > MAX_STANDARD_DEPTH) return;
        const kids = children.get(id) ?? [];
        if (!kids.length) out.set(id, s);
        for (const k of kids) walk(k, depth + 1);
      };
      ids.forEach((id) => walk(id, 0));
      return [...out.values()];
    };

    const wanted = new Set(courses.map((c) => c.courseId));
    const sections = (await this.all<CourseSection>(client, context, `SECTION#${schoolId}#`)).filter((s) =>
      s.entityType === 'SECTION' && s.academicYearId === academicYearId && !!s.courseId && wanted.has(s.courseId));
    const tagged = new Map<string, { ids: Set<string>; classworkItems: number; examPapers: number }>();
    const evidenceOf = (courseId: string) => {
      if (!tagged.has(courseId)) tagged.set(courseId, { ids: new Set(), classworkItems: 0, examPapers: 0 });
      return tagged.get(courseId)!;
    };
    for (const section of sections) {
      const items = await this.all<ClassworkItem>(client, context, `CLASSWORK#${schoolId}#${section.sectionId}#`);
      for (const item of items) {
        if (item.entityType !== 'CLASSWORK' || item.status !== 'published' || !item.learningStandardIds?.length) continue;
        const e = evidenceOf(section.courseId!);
        e.classworkItems++;
        item.learningStandardIds.forEach((id) => e.ids.add(id));
      }
    }
    const exams = (await this.all<Exam>(client, context, `EXAM#${schoolId}#`)).filter((e) => e.entityType === 'EXAM' && e.academicYearId === academicYearId && !isExamTombstoned(e));
    for (const exam of exams) {
      for (const paper of await this.all<ExamCourse>(client, context, `EXAM_COURSE#${exam.examId}#`)) {
        if (!wanted.has(paper.courseId) || !paper.learningStandardIds?.length) continue;
        const e = evidenceOf(paper.courseId);
        e.examPapers++;
        paper.learningStandardIds.forEach((id) => e.ids.add(id));
      }
    }

    const rows: Row[] = [];
    for (const course of courses.sort((a, b) => a.courseCode.localeCompare(b.courseCode))) {
      const outcomes = outcomesUnder(course.learningStandardIds ?? []);
      const evidence = tagged.get(course.courseId) ?? { ids: new Set<string>(), classworkItems: 0, examPapers: 0 };
      const grades = (course.gradeLevels ?? []).filter((g) => !grade || normalise(g) === grade);
      for (const gradeLevel of grades) {
        const g = normalise(gradeLevel);
        const aligned = outcomes.filter((o) => !o.gradeLevels?.length || o.gradeLevels.some((x) => normalise(x) === g)).map((o) => o.learningStandardId).sort();
        const assessed = aligned.filter((id) => evidence.ids.has(id));
        rows.push({
          courseId: course.courseId, courseCode: course.courseCode, courseName: course.courseName, gradeLevel,
          aligned: aligned.length, assessed: assessed.length, alignedOutcomeIds: aligned, assessedOutcomeIds: assessed,
          evidence: { classworkItems: evidence.classworkItems, examPapers: evidence.examPapers },
        });
      }
    }
    this.logger.log(`standards coverage: schoolId=${schoolId} academicYearId=${academicYearId} courses=${courses.length} sections=${sections.length} exams=${exams.length}`);
    return { schoolId, academicYearId, courses: rows };
  }

  private all<T>(client: DynamoDBDocumentClient, context: RequestContext, prefix: string): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.query<T>(client, context.tenantId, prefix, undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
  }
}
