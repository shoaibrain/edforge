/**
 * NET-1 (#752) — every open classroom of a school with its student count, the
 * day's attendance and the term's gradebook, from four school-wide reads
 * (classrooms, classroom enrollments, the day's classroom attendance, the
 * term's grades) grouped by classroom. The Classrooms tab made three reads per
 * classroom for the same figures.
 */
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { academicFlagOn, decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import {
  markState,
  type SectionClassworkSummaryDto,
  type SectionsSummaryQueryDto,
  type SectionsSummaryResponseDto,
  type SectionSummaryItemDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { sectionOperational } from '../common/section-operational';
import { meetsOn } from '../common/school-calendar';
import { attendanceDue } from '../attendance/attendance-due';
import { AttendancePolicyResolverService } from '../attendance/attendance-policy-resolver.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { SchoolCalendarService } from '../common/services/school-calendar.service';
import { GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { CourseSection } from '../common/entities/course.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import type { SectionAttendance } from '../common/entities/section-attendance.entity';
import type { AssignmentGrade, Grade } from '../common/entities/grade.entity';
import type { ClassworkItem, ClassworkTopic } from '../common/entities/classwork.entity';
import { teachingRoleOnDate } from './section-staff';

type Client = Awaited<ReturnType<DynamoDBClientService['getClient']>>;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

type Term = { termId: string; startDate: string; endDate: string };

/** #1628 R4B-2: one classroom's classwork health; `term` undefined means no term resolved. */
export function classworkHealth(items: ClassworkItem[], topics: number, date: string, term: Term | undefined): SectionClassworkSummaryDto {
  const byStatus: Record<string, number> = {};
  const byType: Record<string, number> = {};
  const weekEnd = addDays(date, 6);
  let dueNext7Days = 0;
  let lastPublishedAt: string | null = null;
  for (const item of items) {
    byStatus[item.status] = (byStatus[item.status] ?? 0) + 1;
    byType[item.type] = (byType[item.type] ?? 0) + 1;
    const due = item.dueDate?.slice(0, 10);
    if (item.status !== 'draft' && due && due >= date && due <= weekEnd) dueNext7Days++;
    if (item.status === 'published' && item.publishedAt && (!lastPublishedAt || item.publishedAt > lastPublishedAt)) lastPublishedAt = item.publishedAt;
  }
  const hasAnyThisTerm = term
    ? items.some((item) => {
        const day = (item.dueDate ?? item.publishedAt ?? item.createdAt)?.slice(0, 10);
        return !!day && day >= term.startDate.slice(0, 10) && day <= term.endDate.slice(0, 10);
      })
    : null;
  return { byStatus, byType, dueNext7Days, topicsCount: topics, lastPublishedAt, hasAnyThisTerm };
}

export function dayState(studentCount: number, recordedCount: number): SectionSummaryItemDto['attendance']['state'] {
  if (studentCount === 0) return 'empty';
  if (recordedCount === 0) return 'not_started';
  return recordedCount >= studentCount ? 'complete' : 'in_progress';
}

function groupBy<T>(items: T[], key: (item: T) => string | undefined): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    if (!k) continue;
    const list = out.get(k);
    if (list) list.push(item);
    else out.set(k, [item]);
  }
  return out;
}

// The school-wide reads ask only for what the counts below use.
const ENROLLMENT_FIELDS = ['sectionId', 'studentId'] as const;
const ATTENDANCE_FIELDS = ['sectionId', 'studentId', 'status', 'isActive'] as const;
const GRADE_FIELDS = ['sectionId', 'studentId', 'numericGrade', 'isFinal', 'isPassing', 'assignments'] as const;
const SECTION_NAME_FIELDS = ['sectionName', 'sectionNumber', 'gradeLevel', 'courseId', 'courseName', 'courseCode', 'primaryTeacherId', 'primaryTeacherName'] as const;

function sectionNames(s: CourseSection): Partial<Record<typeof SECTION_NAME_FIELDS[number], string>> {
  const out: Partial<Record<typeof SECTION_NAME_FIELDS[number], string>> = {};
  for (const field of SECTION_NAME_FIELDS) {
    const value = s[field];
    if (typeof value === 'string' && value) out[field] = value;
  }
  return out;
}

@Injectable()
export class SectionsSummaryService {
  private readonly logger = new Logger(SectionsSummaryService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly identityClient: IdentityClientService,
    private readonly schoolCalendar: SchoolCalendarService,
    private readonly policyResolver: AttendancePolicyResolverService,
  ) {}

  async summary(query: SectionsSummaryQueryDto, context: RequestContext): Promise<SectionsSummaryResponseDto> {
    const { schoolId, termId, academicYearId } = query;
    if (!schoolId) throw new BadRequestException({ code: 'SCHOOL_ID_REQUIRED', message: 'schoolId is required', meta: {} });
    if (query.date !== undefined && !ISO_DAY.test(query.date)) {
      throw new BadRequestException({ code: 'INVALID_DATE', message: 'date must be YYYY-MM-DD', meta: { fields: ['date'] } });
    }
    if (query.teacher !== undefined && query.teacher !== 'me') {
      throw new BadRequestException({ code: 'INVALID_TEACHER', message: "teacher must be 'me'", meta: { fields: ['teacher'] } });
    }
    const date = query.date ?? localIsoDate(await this.identityClient.getTenantTimezone(context));
    const includes = new Set((query.include ?? '').split(',').map((v) => v.trim()).filter(Boolean));
    const withClasswork = includes.has('classwork');

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const school = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const [staffId, classwork, scope, sections, enrollments, records, grades, isSchoolDay] = await Promise.all([
      query.teacher === 'me' ? this.ownStaffId(context) : Promise.resolve(undefined),
      withClasswork ? this.schoolClasswork(client, school, schoolId) : Promise.resolve(undefined),
      this.dataScope.resolveScope(context.userId, schoolId, context),
      this.everyPage<CourseSection>(client, 'GSI1', school, 'SECTION#',
        `entityType = :type${academicYearId ? ' AND academicYearId = :year' : ''}`,
        { ':type': 'SECTION', ...(academicYearId && { ':year': academicYearId }) })
        .then((rows) => rows.filter((s) => sectionOperational(s))),
      this.everyPage<SectionEnrollment>(client, 'GSI1', school, 'SEC_ENROLL#', 'isActive = :live', { ':live': true }, ENROLLMENT_FIELDS),
      this.everyPage<SectionAttendance>(client, 'GSI3', GSIKeyBuilder.attendanceDate(context.tenantId, schoolId, date), 'SEC_ATTEND#', undefined, undefined, ATTENDANCE_FIELDS),
      termId
        ? this.everyPage<Grade>(client, 'GSI1', school, 'GRADE#', 'termId = :term AND attribute_exists(sectionId)', { ':term': termId }, GRADE_FIELDS)
        : Promise.resolve([] as Grade[]),
      this.isSchoolDay(schoolId, academicYearId, date, context),
    ]);

    const rosterBySection = groupBy(enrollments, (e) => e.sectionId);
    const recordsBySection = groupBy(records.filter((r) => (r as { isActive?: boolean }).isActive !== false), (r) => r.sectionId);
    const gradesBySection = groupBy(grades, (g) => g.sectionId);

    const expected = includes.has('expected') ? await this.expectedToday(schoolId, sections, date, isSchoolDay, context) : undefined;

    const roleOf = (s: CourseSection) => (staffId ? teachingRoleOnDate(s, staffId, date) : null);
    const visible = sections
      .filter((s) => this.dataScope.isSectionInScope(scope, s.sectionId))
      .filter((s) => query.teacher !== 'me' || roleOf(s) !== null);
    const terms = classwork ? await this.termsFor(schoolId, visible, academicYearId, context) : undefined;

    const items = visible
      .map((s): SectionSummaryItemDto => {
        const roster = new Set((rosterBySection.get(s.sectionId) ?? []).map((e) => e.studentId));
        const byStatus: Record<string, number> = {};
        const recorded = new Set<string>();
        for (const r of recordsBySection.get(s.sectionId) ?? []) {
          if (!roster.has(r.studentId) || recorded.has(r.studentId) || !this.dataScope.isStudentInScope(scope, r.studentId)) continue;
          recorded.add(r.studentId);
          byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
        }
        return {
          sectionId: s.sectionId,
          ...sectionNames(s),
          ...(s.keepsDailyRegister !== undefined && { keepsDailyRegister: s.keepsDailyRegister }),
          studentCount: roster.size,
          ...(expected && { expected: expected.has(s.sectionId) }),
          attendance: { recordedCount: recorded.size, byStatus, state: dayState(roster.size, recorded.size) },
          gradebook: termId ? this.gradebook(roster, gradesBySection.get(s.sectionId) ?? []) : null,
          ...(query.teacher === 'me' ? { teachingRole: roleOf(s)! } : {}),
          ...(withClasswork
            ? {
                classwork: classwork
                  ? classworkHealth(
                      classwork.items.get(s.sectionId) ?? [],
                      classwork.topics.get(s.sectionId) ?? 0,
                      date,
                      terms?.(s, date),
                    )
                  : null,
              }
            : {}),
        };
      });

    return { schoolId, date, termId: termId ?? null, isSchoolDay, items };
  }

  /**
   * The classrooms that owe attendance on `date`, by the overview's rule, with
   * register classrooms designated across the whole school; undefined when a
   * read it needs is unavailable.
   */
  private async expectedToday(schoolId: string, sections: CourseSection[], date: string, isSchoolDay: boolean | null, context: RequestContext): Promise<Set<string> | undefined> {
    if (isSchoolDay === null) return undefined;
    try {
      const [schoolWeek, flagOn, mode] = await Promise.all([
        this.schoolCalendar.schoolWeek(schoolId, context.tenantId, context),
        academicFlagOn('acadRegisterSections', context.tenantId),
        this.policyResolver.resolveEffectivePolicy(schoolId, context, { strict: true }).then((p) => p.effectiveMode),
      ]);
      const due = attendanceDue(
        sections.map((s) => ({ keepsDailyRegister: s.keepsDailyRegister, meetsToday: meetsOn(s, date, schoolWeek, undefined) })),
        { isInstructionalDay: isSchoolDay },
        flagOn,
        mode,
      );
      return due && new Set(sections.filter((_, i) => due[i]).map((s) => s.sectionId));
    } catch (err) {
      this.logger.warn(`sections summary expected registers unavailable for ${schoolId} ${date}: ${(err as Error).message}`);
      return undefined;
    }
  }

  /** #1628 R4B-1: the caller's staff record; none (an admin who teaches nothing) means no classrooms. */
  private async ownStaffId(context: RequestContext): Promise<string | null> {
    const { staffId } = await this.identityClient.getOwnStaffId(context.userId, context);
    return staffId ?? null;
  }

  /** #1628 R4B-2: the school's classwork and topics grouped by classroom; undefined when a read fails. */
  private async schoolClasswork(client: Client, school: string, schoolId: string): Promise<{ items: Map<string, ClassworkItem[]>; topics: Map<string, number> } | undefined> {
    try {
      const [items, topics] = await Promise.all([
        this.everyPage<ClassworkItem>(client, 'GSI1', school, 'CLASSWORK#'),
        this.everyPage<ClassworkTopic>(client, 'GSI1', school, 'CLASSWORK_TOPIC#'),
      ]);
      const topicCounts = new Map<string, number>();
      for (const t of topics) if (t.sectionId) topicCounts.set(t.sectionId, (topicCounts.get(t.sectionId) ?? 0) + 1);
      return { items: groupBy(items.filter((i) => (i.entityType ?? 'CLASSWORK') === 'CLASSWORK'), (i) => i.sectionId), topics: topicCounts };
    } catch (err) {
      this.logger.warn(`sections summary classwork unavailable for ${schoolId}: ${(err as Error).message}`);
      return undefined;
    }
  }

  /** The term of a classroom: its own `termId`, else the grading period holding the date. */
  private async termsFor(
    schoolId: string,
    sections: CourseSection[],
    academicYearId: string | undefined,
    context: RequestContext,
  ): Promise<(s: CourseSection, date: string) => Term | undefined> {
    const years = [...new Set(sections.map((s) => s.academicYearId ?? academicYearId).filter((y): y is string => !!y))];
    const byYear = new Map<string, Term[]>();
    await Promise.all(years.map(async (year) => {
      try {
        byYear.set(year, await this.identityClient.getGradingPeriods(schoolId, year, context));
      } catch (err) {
        this.logger.warn(`sections summary terms unavailable for ${schoolId}: ${(err as Error).message}`);
      }
    }));
    return (s, date) => {
      const periods = byYear.get(s.academicYearId ?? academicYearId ?? '') ?? [];
      return (s.termId ? periods.find((p) => p.termId === s.termId) : undefined)
        ?? periods.find((p) => p.startDate.slice(0, 10) <= date && p.endDate.slice(0, 10) >= date);
    };
  }

  private async isSchoolDay(schoolId: string, academicYearId: string | undefined, date: string, context: RequestContext): Promise<boolean | null> {
    try {
      const [day] = (await this.schoolCalendar.range(schoolId, { academicYearId, from: date, to: date }, context)).days;
      return day ? day.isInstructionalDay : null;
    } catch (err) {
      this.logger.warn(`sections summary school day unavailable for ${schoolId} ${date}: ${(err as Error).message}`);
      return null;
    }
  }

  private gradebook(roster: Set<string>, grades: Grade[]): NonNullable<SectionSummaryItemDto['gradebook']> {
    const byStudent = new Map<string, Grade>();
    for (const g of grades) if (roster.has(g.studentId)) byStudent.set(g.studentId, g);
    const rows = [...byStudent.values()];
    const numeric = rows.map((g) => g.numericGrade).filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
    const finalizedCount = rows.filter((g) => g.isFinal).length;

    const marksByStudent = new Map<string, Map<string, AssignmentGrade>>();
    const assessments = new Set<string>();
    for (const row of rows) {
      const marks = new Map<string, AssignmentGrade>();
      for (const a of row.assignments ?? []) {
        if (!a.isDropped) assessments.add(a.assignmentId);
        if (!marks.has(a.assignmentId) || marks.get(a.assignmentId)!.isDropped) marks.set(a.assignmentId, a);
      }
      marksByStudent.set(row.studentId, marks);
    }

    let enteredCells = 0;
    let zeroOnEverythingCount = 0;
    for (const studentId of roster) {
      const marks = marksByStudent.get(studentId);
      let scored = 0;
      let allZero = true;
      for (const assessmentId of assessments) {
        const mark = marks?.get(assessmentId);
        const state = mark ? markState(mark) : 'blank';
        if (state === 'blank') continue;
        enteredCells++;
        if (state === 'scored') {
          scored++;
          if (mark!.earnedPoints !== 0) allZero = false;
        }
      }
      if (scored >= 2 && allZero) zeroOnEverythingCount++;
    }
    const totalCells = roster.size * assessments.size;
    const blankCount = totalCells - enteredCells;

    return {
      gradedStudentCount: rows.length,
      finalizedCount,
      passingCount: rows.filter((g) => g.isPassing === true).length,
      averagePercentage: numeric.length ? Math.round((numeric.reduce((a, b) => a + b, 0) / numeric.length) * 100) / 100 : null,
      assessmentCount: assessments.size,
      totalCells,
      enteredCells,
      blankCount,
      zeroOnEverythingCount,
      ready: totalCells > 0 && blankCount === 0 && finalizedCount < roster.size,
    };
  }

  private everyPage<T>(client: Client, index: string, pk: string, skPrefix: string, filter?: string, values?: Record<string, unknown>, fields?: readonly string[]): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<T>(client, index, pk, skPrefix, 'begins_with', filter, values, undefined, limit, true, startKey, fields);
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }
}
