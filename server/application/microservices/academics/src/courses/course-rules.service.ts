/**
 * Course Rules Service — the course integrity rules shared by create,
 * update and the `/courses/validate` dry run, so the course pages' live
 * checks and the save always agree. Codes and `meta` shapes come from
 * `@aibrains/shared-types` (course-rules.schema).
 *
 * Blocking rules: course code free, grades offered by the school (1), no
 * grade removed while students of it are in an active section (2), no
 * prerequisite cycle (3), no course as both prerequisite and corequisite
 * (4), course type and credit type agree (5). Warnings, which never block
 * and come back from `/validate`, create and update alike: a likely
 * duplicate (6), grades outside the subject's curriculum band (7), credits
 * against the archetype's credit-hour defaults (8).
 *
 * On create and update the code rule always refuses, as it did before.
 * Rules 1–5 are new refusals of traffic that succeeds today, so they run
 * behind the academics flag `acadCourseRules`: off skips them, warn logs and
 * counts `AcadCourseRule` by code, enforce refuses. `/validate` always
 * reports every rule.
 */

import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  COURSE_ERROR_HTTP_STATUS,
  allowedCreditTypes,
  courseCreditExpectation,
  getArchetypeCurriculum,
  gradesNotIn,
  gradesOutsideBand,
  isGradeInList,
  isSameGrade,
  subjectGradeBand,
  type Archetype,
  type CourseCodeAvailabilityResponseDto,
  type CourseImpactResponseDto,
  type CourseUsageItemDto,
  type CourseUsageResponseDto,
  type CourseRuleIssue,
  type CreateCourseDto,
  type GradeSectionCount,
  type ValidateCourseResponseDto,
} from '@aibrains/shared-types';
import { decodeKey, flaggedRefusal, queryEveryPage, academicFlag } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService, SchoolResponse } from '../common/services/identity-client.service';
import { TenantMetadataReaderService } from '../common/services/tenant-metadata-reader.service';
import { resolveArchetypeOrDegrade } from '../common/services/resolve-archetype';
import { Course, CourseSection } from '../common/entities/course.entity';
import { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { examCourseSchoolGsi1pk } from '../common/entities/exam-course.entity';
import { CourseOffering } from '../common/entities/course-offering.entity';
import { isEnrolled, readYearEnrollments } from '../enrollment/enrollment-counts';
import { isLive } from '../common/section-operational';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext } from '../common/entities/base.entity';

const MAX_CYCLE_HOPS = 10;
const COURSE_CODE_MAX = 20;

/** The course fields the rules read. A create body, or a PATCH body on update. */
export type CourseDraft = Partial<
  Pick<
    CreateCourseDto,
    | 'courseCode'
    | 'courseName'
    | 'gradeLevels'
    | 'academicSubject'
    | 'courseType'
    | 'creditType'
    | 'credits'
    | 'prerequisites'
    | 'corequisites'
  >
>;

export interface EvaluateInput {
  mode: 'create' | 'update';
  schoolId: string;
  draft: CourseDraft;
  /** The stored course, on update. */
  existing?: Course;
  /** The school, when the caller already fetched it. */
  school?: SchoolResponse;
  includeWarnings: boolean;
  /** Only the code rule, which create always enforced; the rest are flagged. */
  codeRuleOnly?: boolean;
}

type Client = Awaited<ReturnType<DynamoDBClientService['getClient']>>;

/** Request-scoped loaders, so each read runs at most once per evaluation. */
class RuleRun {
  private cache = new Map<string, Promise<unknown>>();

  once<T>(key: string, load: () => Promise<T>): Promise<T> {
    if (!this.cache.has(key)) this.cache.set(key, load());
    return this.cache.get(key) as Promise<T>;
  }
}

export function normalizeCourseName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

@Injectable()
export class CourseRulesService {
  private readonly logger = new Logger(CourseRulesService.name);
  private _tenantMetadataReader?: TenantMetadataReaderService;

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
  ) {}

  // ============================================
  // Entry points
  // ============================================

  /** Run every rule that applies; never writes. */
  async evaluate(input: EvaluateInput, context: RequestContext): Promise<ValidateCourseResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const run = new RuleRun();
    const errors: CourseRuleIssue[] = [];
    const warnings: CourseRuleIssue[] = [];
    const push = (issue: CourseRuleIssue | null) => {
      if (!issue) return;
      (issue.severity === 'error' ? errors : warnings).push(issue);
    };

    push(await this.checkCodeTaken(input, client, context, run));
    if (!input.codeRuleOnly) {
      push(await this.checkGradesOffered(input, context, run));
      push(await this.checkGradeRemoval(input, client, context, run));
      push(await this.checkPrerequisiteCycle(input, client, context, run));
      push(this.checkPrereqCoreqOverlap(input));
      push(this.checkCreditType(input));
    }

    if (input.includeWarnings) {
      push(await this.checkPossibleDuplicate(input, client, context, run));
      push(await this.checkGradeBand(input, context, run));
      push(await this.checkCredits(input, context, run));
    }

    return { errors, warnings };
  }

  /**
   * Run the rules for a save: throw the first refused failure as a coded
   * error, otherwise return the warnings for the response.
   */
  async assertValid(input: Omit<EvaluateInput, 'includeWarnings' | 'codeRuleOnly'>, context: RequestContext): Promise<CourseRuleIssue[]> {
    const mode = await academicFlag('acadCourseRules', context.tenantId);
    const flagged = mode === 'warn' || mode === 'enforce';
    const { errors, warnings } = await this.evaluate({ ...input, includeWarnings: true, codeRuleOnly: !flagged }, context);
    const taken = errors.find((issue) => issue.code === 'COURSE_CODE_TAKEN');
    if (taken) throw toHttpException(taken);
    if (errors.length === 0) return warnings;
    this.logger.warn(`course rules: ${input.mode} would be refused mode=${mode} codes=${errors.map((e) => e.code).join(',')}`);
    const refused = errors.map((issue) => flaggedRefusal(mode, 'AcadCourseRule', { service: 'academics', code: issue.code }));
    if (refused.some(Boolean)) throw toHttpException(errors[0]);
    return warnings;
  }

  /** The school, with its 404 translated to a NotFoundException. */
  async fetchSchoolOrThrow(schoolId: string, context: RequestContext): Promise<SchoolResponse> {
    const school = await this.identityClient
      .getSchool(schoolId, { userId: context.userId, jwtToken: context.jwtToken, tenantId: context.tenantId })
      .catch((err: { status?: number; response?: { status?: number } }) => {
        if (err?.response?.status === 404 || err?.status === 404) return null;
        throw err;
      });
    if (!school) throw new NotFoundException(`School ${schoolId} not found`);
    return school;
  }

  async codeAvailability(
    schoolId: string,
    code: string,
    context: RequestContext,
  ): Promise<CourseCodeAvailabilityResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const courses = await this.loadSchoolCourses(client, context.tenantId, schoolId);
    const taken = courses.find((c) => c.courseCode === code);
    if (!taken) return { available: true };
    return {
      available: false,
      existingCourseId: taken.courseId,
      suggestion: suggestFreeCode(code, new Set(courses.map((c) => c.courseCode))),
    };
  }

  async impact(courseId: string, schoolId: string, context: RequestContext): Promise<CourseImpactResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [course, sections] = await Promise.all([
      this.dynamoDBClient.getItem<Course>(client, context.tenantId, EntityKeyBuilder.course(schoolId, courseId)),
      this.loadActiveSections(client, context.tenantId, schoolId, courseId),
    ]);
    if (!course) throw new NotFoundException(`Course ${courseId} not found`);

    const [studentGrades, examCount] = await Promise.all([
      this.loadStudentGradesBySection(client, context.tenantId, schoolId, sections),
      this.dynamoDBClient.countGSI(
        client,
        'GSI1',
        examCourseSchoolGsi1pk(context.tenantId, schoolId),
        'exam-course#',
        'begins_with',
        'courseId = :courseId',
        { ':courseId': courseId },
      ),
    ]);

    return {
      activeSectionCount: sections.length,
      activeSectionsByGrade: sectionsByGrade(studentGrades, course.gradeLevels ?? []),
      examCount,
      timetableSlots: sections.filter((s) => !!s.classPeriodId).length,
    };
  }

  /**
   * ACAD-2.B04 (#1253.2) — per course, the year's offerings, active sections,
   * distinct teachers and enrolled students. An offering belongs to the year
   * of its session; students count once per course and only while their
   * school enrollment for the year is enrolled (CORE-12.B01).
   */
  async usage(schoolId: string, academicYearId: string, context: RequestContext): Promise<CourseUsageResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const partition = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const [offerings, sections, sectionEnrollments, yearEnrollments] = await Promise.all([
      this.queryAll<CourseOffering>(client, partition, 'COURSE#', 'entityType = :entityType', { ':entityType': 'COURSE_OFFERING' }),
      this.queryAll<CourseSection>(client, partition, 'SECTION#', 'academicYearId = :yearId AND isActive = :isActive', { ':yearId': academicYearId, ':isActive': true }),
      this.queryAll<SectionEnrollment>(client, partition, 'SEC_ENROLL#', 'academicYearId = :yearId AND isActive = :isActive', { ':yearId': academicYearId, ':isActive': true }),
      readYearEnrollments(this.dynamoDBClient, client, context.tenantId, schoolId, academicYearId),
    ]);

    const sessionYear = new Map<string, string | undefined>();
    const sessionIds = [...new Set(offerings.map((o) => o.academicSessionId))];
    await Promise.all(sessionIds.map(async (sessionId) => {
      const session = await this.identityClient.getAcademicSession(schoolId, sessionId, {
        userId: context.userId, jwtToken: context.jwtToken, tenantId: context.tenantId,
      });
      // Left out rather than refused: one stale offering must not fail the whole school's summary.
      if (!session) this.logger.warn(`course usage: academic session ${sessionId} not found; its offerings are left out`);
      if (session) sessionYear.set(sessionId, session.academicYearId);
    }));
    const unknownSessionIds = sessionIds.filter((id) => !sessionYear.has(id));

    const enrolled = new Set(yearEnrollments.filter((e) => isEnrolled(e.status)).map((e) => e.studentId));
    const coursed = sections.filter((s): s is CourseSection & { courseId: string } => !!s.courseId);
    const sectionCourse = new Map(coursed.map((s) => [s.sectionId, s.courseId]));
    const byCourse = new Map<string, { offerings: number; sections: number; teachers: Set<string>; students: Set<string> }>();
    const entry = (courseId: string) => {
      let e = byCourse.get(courseId);
      if (!e) byCourse.set(courseId, (e = { offerings: 0, sections: 0, teachers: new Set(), students: new Set() }));
      return e;
    };
    for (const offering of offerings) {
      if (sessionYear.get(offering.academicSessionId) === academicYearId) entry(offering.courseId).offerings++;
    }
    for (const section of coursed) {
      const e = entry(section.courseId);
      e.sections++;
      for (const id of [section.primaryTeacherId, ...(section.coTeacherIds ?? [])]) if (id) e.teachers.add(id);
    }
    for (const row of sectionEnrollments) {
      const courseId = sectionCourse.get(row.sectionId);
      if (courseId && enrolled.has(row.studentId)) entry(courseId).students.add(row.studentId);
    }

    const items: CourseUsageItemDto[] = [...byCourse.entries()].map(([courseId, e]) => ({
      courseId,
      offeringCount: e.offerings,
      activeSectionCount: e.sections,
      teacherCount: e.teachers.size,
      enrolledStudentCount: e.students.size,
    }));
    return {
      academicYearId,
      items: items.filter((i) => i.offeringCount > 0 || i.activeSectionCount > 0),
      // The caller can tell that the offering counts are not the whole picture.
      ...(unknownSessionIds.length > 0 ? { unknownSessionIds } : {}),
    };
  }

  /** Active sections of a course; the deactivate guard needs the count. */
  async countActiveSections(courseId: string, schoolId: string, context: RequestContext): Promise<number> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    return (await this.loadActiveSections(client, context.tenantId, schoolId, courseId)).length;
  }

  // ============================================
  // Blocking rules
  // ============================================

  private async checkCodeTaken(
    input: EvaluateInput,
    client: Client,
    context: RequestContext,
    run: RuleRun,
  ): Promise<CourseRuleIssue | null> {
    const code = input.draft.courseCode;
    if (input.mode !== 'create' || !code) return null;
    const courses = await this.schoolCourses(run, client, context, input.schoolId);
    const taken = courses.find((c) => c.courseCode === code);
    if (!taken) return null;
    return {
      code: 'COURSE_CODE_TAKEN',
      severity: 'error',
      field: 'courseCode',
      message: `Course code ${code} is already used by ${taken.courseName} in this school.`,
      meta: {
        existingCourseId: taken.courseId,
        suggestion: suggestFreeCode(code, new Set(courses.map((c) => c.courseCode))),
      },
    };
  }

  /** Rule 1. On update only added grades are checked, so legacy courses stay editable. */
  private async checkGradesOffered(
    input: EvaluateInput,
    context: RequestContext,
    run: RuleRun,
  ): Promise<CourseRuleIssue | null> {
    const grades = input.draft.gradeLevels;
    if (!grades?.length) return null;
    const toCheck = input.mode === 'update' ? gradesNotIn(grades, input.existing?.gradeLevels ?? []) : grades;
    if (toCheck.length === 0) return null;

    const school = input.school ?? (await run.once('school', () => this.fetchSchoolOrThrow(input.schoolId, context)));
    const enabled = school.enabledGradeLevels;
    if (!enabled?.length) {
      this.logger.warn(`checkGradesOffered: school ${input.schoolId} has no enabledGradeLevels; skipping`);
      return null;
    }
    const notOffered = gradesNotIn(toCheck, enabled);
    if (notOffered.length === 0) return null;
    return {
      code: 'COURSE_GRADE_NOT_OFFERED',
      severity: 'error',
      field: 'gradeLevels',
      message: `This school doesn't offer ${listGrades(notOffered)}.`,
      meta: { grades: notOffered },
    };
  }

  /**
   * Rule 2. Sections carry no grade of their own; a grade is in use while an
   * active section of the course holds a student of that grade.
   */
  private async checkGradeRemoval(
    input: EvaluateInput,
    client: Client,
    context: RequestContext,
    run: RuleRun,
  ): Promise<CourseRuleIssue | null> {
    const next = input.draft.gradeLevels;
    const existing = input.existing;
    if (input.mode !== 'update' || !next || !existing) return null;
    const removed = gradesNotIn(existing.gradeLevels ?? [], next);
    if (removed.length === 0) return null;

    const studentGrades = await run.once('studentGrades', async () => {
      const sections = await this.loadActiveSections(client, context.tenantId, input.schoolId, existing.courseId);
      return this.loadStudentGradesBySection(client, context.tenantId, input.schoolId, sections);
    });
    const inUse = sectionsByGrade(studentGrades, removed).filter((g) => removed.includes(g.grade));
    if (inUse.length === 0) return null;
    return {
      code: 'COURSE_GRADE_HAS_SECTIONS',
      severity: 'error',
      field: 'gradeLevels',
      message: `${listGrades(inUse.map((g) => g.grade))} can't be removed while active sections have students in ${inUse.length === 1 ? 'it' : 'them'}.`,
      meta: { grades: inUse },
    };
  }

  /**
   * Rule 3. A loop through prerequisites is impossible to satisfy; a loop of
   * corequisites alone is fine (two courses taken together), so a cycle
   * counts only when it holds at least one prerequisite edge. A new course
   * has no incoming edges, so only edits can close a loop.
   */
  private async checkPrerequisiteCycle(
    input: EvaluateInput,
    client: Client,
    context: RequestContext,
    run: RuleRun,
  ): Promise<CourseRuleIssue | null> {
    const existing = input.existing;
    const { prerequisites, corequisites } = input.draft;
    if (input.mode !== 'update' || !existing) return null;
    if (prerequisites === undefined && corequisites === undefined) return null;

    const start = existing.courseId;
    const startPrereqs = prerequisites ?? existing.prerequisites ?? [];
    const startCoreqs = corequisites ?? existing.corequisites ?? [];
    const courses = await this.schoolCourses(run, client, context, input.schoolId);
    const byId = new Map(courses.map((c) => [c.courseId, c]));
    const codeOf = (id: string) => byId.get(id)?.courseCode ?? (id === start ? existing.courseCode : id);

    const edgesOf = (id: string): Array<{ to: string; prereq: boolean }> => {
      const course = id === start ? undefined : byId.get(id);
      const pre = id === start ? startPrereqs : course?.prerequisites ?? [];
      const co = id === start ? startCoreqs : course?.corequisites ?? [];
      return [...pre.map((to) => ({ to, prereq: true })), ...co.map((to) => ({ to, prereq: false }))];
    };

    if (startPrereqs.includes(start) || startCoreqs.includes(start)) {
      return cycleIssue([codeOf(start), codeOf(start)]);
    }

    type State = { node: string; viaPrereq: boolean; path: string[] };
    const seen = new Set<string>([`${start}|false`]);
    let frontier: State[] = [{ node: start, viaPrereq: false, path: [start] }];
    for (let hop = 0; hop < MAX_CYCLE_HOPS && frontier.length > 0; hop++) {
      const nextFrontier: State[] = [];
      for (const state of frontier) {
        for (const edge of edgesOf(state.node)) {
          const viaPrereq = state.viaPrereq || edge.prereq;
          if (edge.to === start) {
            if (viaPrereq) return cycleIssue([...state.path, start].map(codeOf));
            continue;
          }
          const key = `${edge.to}|${viaPrereq}`;
          if (seen.has(key)) continue;
          seen.add(key);
          nextFrontier.push({ node: edge.to, viaPrereq, path: [...state.path, edge.to] });
        }
      }
      frontier = nextFrontier;
    }
    return null;
  }

  /** Rule 4. */
  private checkPrereqCoreqOverlap(input: EvaluateInput): CourseRuleIssue | null {
    const { prerequisites, corequisites } = input.draft;
    if (prerequisites === undefined && corequisites === undefined) return null;
    const pre = prerequisites ?? input.existing?.prerequisites ?? [];
    const co = new Set(corequisites ?? input.existing?.corequisites ?? []);
    const both = pre.filter((id) => co.has(id));
    if (both.length === 0) return null;
    return {
      code: 'COURSE_PREREQ_COREQ_OVERLAP',
      severity: 'error',
      field: 'corequisites',
      message: 'A course can be a prerequisite or a corequisite, not both.',
      meta: { courseIds: both },
    };
  }

  /**
   * Rule 5. Only an explicitly sent credit type is judged; when the type
   * changes without one, the update resets the credit type to the new
   * type's default instead (see `CoursesService.updateCourse`).
   */
  private checkCreditType(input: EvaluateInput): CourseRuleIssue | null {
    const creditType = input.draft.creditType;
    const courseType = input.draft.courseType ?? input.existing?.courseType;
    if (!creditType || !courseType) return null;
    const allowed = allowedCreditTypes(courseType);
    if (allowed.includes(creditType)) return null;
    return {
      code: 'COURSE_CREDIT_TYPE_MISMATCH',
      severity: 'error',
      field: 'creditType',
      message: `A ${courseType.replace(/_/g, ' ')} course can't carry ${creditType.replace(/_/g, ' ')} credit.`,
      meta: { courseType, creditType, allowed: [...allowed] },
    };
  }

  // ============================================
  // Warnings (validate only)
  // ============================================

  /**
   * Rule 6: same name (case and spacing ignored) and a shared grade among
   * active courses. An update is judged as the course will be, but only when
   * it changes the name or the grades.
   */
  private async checkPossibleDuplicate(
    input: EvaluateInput,
    client: Client,
    context: RequestContext,
    run: RuleRun,
  ): Promise<CourseRuleIssue | null> {
    const name = input.draft.courseName ?? (input.draft.gradeLevels ? input.existing?.courseName : undefined);
    if (!name) return null;
    const grades = input.draft.gradeLevels ?? input.existing?.gradeLevels ?? [];
    if (grades.length === 0) return null;
    const target = normalizeCourseName(name);
    const self = input.existing?.courseId;
    const courses = await this.schoolCourses(run, client, context, input.schoolId);
    const matches = courses
      .filter((c) => c.isActive !== false && c.archived !== true && c.courseId !== self)
      .filter((c) => normalizeCourseName(c.courseName) === target)
      .filter((c) => (c.gradeLevels ?? []).some((g) => isGradeInList(g, grades)))
      .map((c) => ({
        courseId: c.courseId,
        courseCode: c.courseCode,
        courseName: c.courseName,
        gradeLevels: c.gradeLevels ?? [],
      }));
    if (matches.length === 0) return null;
    return {
      code: 'COURSE_POSSIBLE_DUPLICATE',
      severity: 'warning',
      field: 'courseName',
      message:
        matches.length === 1
          ? `A course already looks like this one: ${matches[0].courseCode}.`
          : `${matches.length} courses already look like this one: ${matches.map((m) => m.courseCode).join(', ')}.`,
      meta: { matches },
    };
  }

  /** Rule 7. */
  private async checkGradeBand(
    input: EvaluateInput,
    context: RequestContext,
    run: RuleRun,
  ): Promise<CourseRuleIssue | null> {
    const subject = input.draft.academicSubject ?? input.existing?.academicSubject;
    const grades = input.draft.gradeLevels ?? input.existing?.gradeLevels;
    if (!subject || !grades?.length) return null;
    const archetype = (await run.once('archetype', () => this.resolveArchetype(context.tenantId))) as
      | Archetype
      | undefined;
    const band = subjectGradeBand(subject, archetype);
    if (!band) return null;
    const outside = gradesOutsideBand(grades, band);
    if (outside.length === 0) return null;
    return {
      code: 'COURSE_GRADE_OUTSIDE_BAND',
      severity: 'warning',
      field: 'gradeLevels',
      message: `The curriculum teaches this subject in Grades ${band[0]}–${band[band.length - 1]}; ${listGrades(outside)} ${outside.length === 1 ? 'is' : 'are'} outside it.`,
      meta: { academicSubject: subject, band, outside },
    };
  }

  /**
   * Rule 8 (ACAD-2.B06, #1254.3). Judged when credits, subject or grades
   * change. Pre-primary carries no credits; otherwise the credits should
   * match a default for one of the course's grades. No default, no warning.
   */
  private async checkCredits(
    input: EvaluateInput,
    context: RequestContext,
    run: RuleRun,
  ): Promise<CourseRuleIssue | null> {
    const { draft, existing } = input;
    if (draft.credits === undefined && draft.academicSubject === undefined && draft.gradeLevels === undefined) return null;
    const credits = draft.credits ?? existing?.credits;
    const grades = draft.gradeLevels ?? existing?.gradeLevels ?? [];
    const subject = draft.academicSubject ?? existing?.academicSubject;
    if (credits === undefined || grades.length === 0) return null;
    const archetype = await run.once('archetype', () => this.resolveArchetype(context.tenantId));
    const expected = courseCreditExpectation(getArchetypeCurriculum(archetype), subject, grades);
    if (expected.kind === 'not_credit_bearing') {
      if (credits === 0) return null;
      return {
        code: 'COURSE_CREDITS_NOT_EXPECTED',
        severity: 'warning',
        field: 'credits',
        message: `Pre-primary is not credit-bearing; this course carries ${credits}.`,
        meta: { credits },
      };
    }
    if (expected.kind !== 'defaults' || !subject || expected.byGrade.some((d) => d.creditHours === credits)) return null;
    const hours = [...new Set(expected.byGrade.map((d) => d.creditHours))];
    return {
      code: 'COURSE_CREDITS_DIFFER_FROM_DEFAULT',
      severity: 'warning',
      field: 'credits',
      message: `The curriculum sets ${hours.join(' or ')} credit hours for this subject in these grades; this course carries ${credits}.`,
      meta: { credits, academicSubject: subject, defaults: expected.byGrade },
    };
  }

  // ============================================
  // Data
  // ============================================

  private schoolCourses(run: RuleRun, client: Client, context: RequestContext, schoolId: string): Promise<Course[]> {
    return run.once('courses', () => this.loadSchoolCourses(client, context.tenantId, schoolId));
  }

  private async loadSchoolCourses(client: Client, tenantId: string, schoolId: string): Promise<Course[]> {
    return this.queryAll<Course>(
      client,
      GSIKeyBuilder.schoolScope(tenantId, schoolId),
      'COURSE#',
      'entityType = :entityType',
      { ':entityType': 'COURSE' },
    );
  }

  private async loadActiveSections(
    client: Client,
    tenantId: string,
    schoolId: string,
    courseId: string,
  ): Promise<CourseSection[]> {
    // Legacy classrooms store isActive as the string 'true'; an `isActive = true` filter drops them.
    const sections = await this.queryAll<CourseSection>(
      client,
      GSIKeyBuilder.schoolScope(tenantId, schoolId),
      `SECTION#${courseId}#`,
      'entityType = :entityType',
      { ':entityType': 'SECTION' },
    );
    return sections.filter((s) => isLive(s.isActive));
  }

  /** Per active section, the grades of its active students. */
  private async loadStudentGradesBySection(
    client: Client,
    tenantId: string,
    schoolId: string,
    sections: CourseSection[],
  ): Promise<string[][]> {
    return Promise.all(
      sections.map(async (section) => {
        const enrollments = await this.queryAll<SectionEnrollment>(
          client,
          GSIKeyBuilder.schoolScope(tenantId, schoolId),
          `SEC_ENROLL#${section.sectionId}#`,
          'isActive = :isActive',
          { ':isActive': true },
        );
        return [...new Set(enrollments.map((e) => e.currentGradeLevel).filter((g): g is string => !!g))];
      }),
    );
  }

  private queryAll<T>(
    client: Client,
    pk: string,
    skPrefix: string,
    filter: string,
    values: Record<string, unknown>,
  ): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<T>(
        client, 'GSI1', pk, skPrefix, 'begins_with', filter, values, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }

  private resolveArchetype(tenantId: string): Promise<string | undefined> {
    if (!this._tenantMetadataReader) this._tenantMetadataReader = new TenantMetadataReaderService();
    return resolveArchetypeOrDegrade(this._tenantMetadataReader, tenantId, this.logger, 'skipping the grade band check');
  }
}

// ============================================
// Helpers
// ============================================

function cycleIssue(cycle: string[]): CourseRuleIssue {
  return {
    code: 'COURSE_PREREQ_CYCLE',
    severity: 'error',
    field: 'prerequisites',
    message: `These prerequisites loop back to this course: ${cycle.join(' → ')}.`,
    meta: { cycle },
  };
}

/**
 * Sections holding students of each grade, keyed by the listed grade labels
 * a student's grade matches ("Class 7" counts under "7"); student grades
 * that match none keep their own label.
 */
export function sectionsByGrade(studentGradesBySection: string[][], grades: readonly string[]): GradeSectionCount[] {
  const counts = new Map<string, number>();
  for (const sectionGrades of studentGradesBySection) {
    const labels = new Set(sectionGrades.map((g) => grades.find((label) => isSameGrade(g, label)) ?? g));
    for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()].map(([grade, sectionCount]) => ({ grade, sectionCount }));
}

/** The first of CODE-2 … CODE-99 not in use, kept within the 20-character limit. */
export function suggestFreeCode(code: string, taken: Set<string>): string | undefined {
  for (let n = 2; n < 100; n++) {
    const suffix = `-${n}`;
    const candidate = `${code.slice(0, COURSE_CODE_MAX - suffix.length).replace(/-+$/, '')}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return undefined;
}

function listGrades(grades: string[]): string {
  const label = (g: string) => (/^\d+$/.test(g) ? `Grade ${g}` : g);
  if (grades.length === 1) return label(grades[0]);
  return `${grades.slice(0, -1).map(label).join(', ')} and ${label(grades[grades.length - 1])}`;
}

/** A blocking issue in the standard `{ code, message, meta }` error envelope. */
export function toHttpException(issue: CourseRuleIssue): HttpException {
  const body = { code: issue.code, message: issue.message, meta: issue.meta };
  const status = COURSE_ERROR_HTTP_STATUS[issue.code as keyof typeof COURSE_ERROR_HTTP_STATUS];
  return status === 409 ? new ConflictException(body) : new BadRequestException(body);
}
