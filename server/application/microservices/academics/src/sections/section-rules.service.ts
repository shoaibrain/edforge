/**
 * Section Rules Service — the classroom integrity rules shared by create,
 * update and the `/sections/check` dry run (ACAD-3.B09, #1264), so the
 * classroom form's checks and the save agree. Codes and `meta` shapes come
 * from `@aibrains/shared-types` (section-rules.schema).
 *
 * On save, new input is always checked (staff[] positions, meetings[],
 * effectiveDate), and the identifier stays unique as before, now within the
 * course and academic year (Ed-Fi Section is unique per course offering and
 * session). Teacher and room clashes, duplicates built from the legacy
 * teacher fields and case-insensitive identifier matching are new refusals
 * of saves that succeed today, so they run behind the academics flag
 * `acadSectionRules`: off skips them, warn logs and counts `AcadSectionRule`
 * by code, enforce refuses. `/check` always reports every rule.
 */
import { BadRequestException, ConflictException, HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  SECTION_ERROR_HTTP_STATUS,
  SECTION_TEACHER_LOAD_LIMIT,
  nextSectionIdentifier,
  sameSectionIdentifier,
  sectionMeetings,
  type CheckSectionRequestDto,
  type CheckSectionResponseDto,
  type SectionAvailabilityQueryDto,
  type SectionAvailabilityResponseDto,
  type SectionBusyCell,
  type SectionIdentifierAvailabilityQueryDto,
  type SectionIdentifierAvailabilityResponseDto,
  type SectionImpactResponseDto,
  type SectionMeeting,
  type SectionRuleIssue,
  type SectionStaff,
} from '@aibrains/shared-types';
import { decodeKey, flaggedRefusal, queryEveryPage, academicFlag } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService, type ClassPeriodResponse } from '../common/services/identity-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { Course, CourseSection } from '../common/entities/course.entity';
import type { SectionAttendanceTaken } from '../common/entities/section-attendance-taken.entity';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext } from '../common/entities/base.entity';
import { currentStaff, meetingIssues, resolveStaff } from './section-staff';

/** What the server assumes when a school has no configuration (as the school-hours check does). */
const DEFAULT_SCHOOL_DAYS = [1, 2, 3, 4, 5];

/** The classroom as a write would leave it; rules read only what is present. */
export interface SectionDraft {
  sectionId?: string;
  courseId?: string;
  academicYearId?: string;
  termId?: string;
  sectionNumber?: string;
  staff: SectionStaff[];
  locationId?: string;
  roomId?: string;
  meetings: SectionMeeting[];
  maxEnrollment?: number;
  enrolled?: number;
}

type Client = DynamoDBDocumentClient;

const label = (s: Pick<CourseSection, 'sectionNumber' | 'courseName' | 'sectionName'>) =>
  s.sectionName?.trim() || [s.sectionNumber, s.courseName].filter(Boolean).join(' ');

/** Two classrooms run at the same time of year: same year, and not two different terms. */
/** The same room: the same Ed-Fi location or the same legacy room id (a create may carry either). */
const sameRoom = (s: Pick<CourseSection, 'locationId' | 'roomId'>, d: { locationId?: string; roomId?: string }) =>
  (!!d.locationId && s.locationId === d.locationId) || (!!d.roomId && s.roomId === d.roomId);

const sameTime = (s: Pick<CourseSection, 'academicYearId' | 'termId'>, d: Pick<SectionDraft, 'academicYearId' | 'termId'>) =>
  !!d.academicYearId && s.academicYearId === d.academicYearId && !(s.termId && d.termId && s.termId !== d.termId);

export function todayIso(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Latest date a change can apply from: a day of slack, as a school ahead of UTC can already be on tomorrow. */
function latestEffectiveDate(now = new Date()): string {
  const d = new Date(now);
  d.setUTCDate(d.getUTCDate() + 1);
  return todayIso(d);
}

export function effectiveDateIssue(effectiveDate: string | undefined, now = new Date()): SectionRuleIssue[] {
  if (!effectiveDate || effectiveDate <= latestEffectiveDate(now)) return [];
  return [{
    code: 'SECTION_EFFECTIVE_DATE_IN_FUTURE', severity: 'error', field: 'effectiveDate',
    message: 'Changes can apply from today or an earlier date.', meta: { effectiveDate },
  }];
}

/** Teacher and room clashes between the draft's meetings and other live classrooms at the same time of year. */
export function busyCells(
  draft: Pick<SectionDraft, 'sectionId' | 'academicYearId' | 'termId' | 'locationId' | 'roomId'> & { staffIds: string[] },
  sections: readonly CourseSection[],
  schoolDays: readonly number[],
): SectionBusyCell[] {
  const staff = new Set(draft.staffIds);
  const cells: SectionBusyCell[] = [];
  for (const s of sections) {
    if (s.isActive === false || s.sectionId === draft.sectionId || !sameTime(s, draft)) continue;
    const shared = currentStaff(s).map((m) => m.staffId).filter((id) => staff.has(id));
    const sharedRoom = sameRoom(s, draft);
    if (shared.length === 0 && !sharedRoom) continue;
    for (const m of sectionMeetings(s, schoolDays)) {
      for (const staffId of shared) cells.push({ ...m, reason: 'teacher', sectionId: s.sectionId, label: label(s), staffId });
      if (sharedRoom) cells.push({ ...m, reason: 'room', sectionId: s.sectionId, label: label(s) });
    }
  }
  return cells;
}

/** Each ClassPeriod's time of day in minutes, for periods with a readable start and end. */
export type PeriodTimes = ReadonlyMap<string, { start: number; end: number }>;

const minutesOf = (t: unknown): number | undefined => {
  const m = typeof t === 'string' ? /^(\d{1,2}):(\d{2})/.exec(t) : null;
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined;
};

export function periodTimes(periods: ReadonlyArray<Pick<ClassPeriodResponse, 'periodId' | 'startTime' | 'endTime'>>): PeriodTimes {
  const times = new Map<string, { start: number; end: number }>();
  for (const p of periods) {
    const start = minutesOf(p.startTime);
    const end = minutesOf(p.endTime);
    if (start !== undefined && end !== undefined && end > start) times.set(p.periodId, { start, end });
  }
  return times;
}

/**
 * R4B-11 (#1627 item 7): two meetings clash on the same weekday when they name
 * the same period or, across period sets, when their ClassPeriod times
 * overlap. A period without readable times only clashes with itself.
 */
export function sameSlot(a: SectionMeeting, b: SectionMeeting, times: PeriodTimes): boolean {
  if (a.dayOfWeek !== b.dayOfWeek) return false;
  if (a.classPeriodId === b.classPeriodId) return true;
  const x = times.get(a.classPeriodId);
  const y = times.get(b.classPeriodId);
  return !!x && !!y && x.start < y.end && y.start < x.end;
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Names for the clash messages: periods by id, and teachers the caller already knows. */
export interface ClashNames {
  periods?: ReadonlyMap<string, string>;
  staff?: ReadonlyMap<string, string>;
}

function staffNames(sections: readonly CourseSection[], extra?: CourseSection): Map<string, string> {
  const names = new Map<string, string>();
  const add = (s: CourseSection) => {
    const primary = s.primaryTeacherName?.trim();
    if (s.primaryTeacherId && primary) names.set(s.primaryTeacherId, primary);
    for (const m of s.staff ?? []) {
      const name = (m as { staffName?: string }).staffName?.trim();
      if (name) names.set(m.staffId, name);
    }
  };
  for (const s of sections) add(s);
  if (extra) add(extra);
  return names;
}

export function clashIssues(
  draft: SectionDraft,
  sections: readonly CourseSection[],
  schoolDays: readonly number[],
  times: PeriodTimes = new Map(),
  names: ClashNames = {},
): SectionRuleIssue[] {
  const busy = busyCells({ ...draft, staffIds: draft.staff.map((s) => s.staffId) }, sections, schoolDays);
  const byId = new Map(sections.map((s) => [s.sectionId, s]));
  // A co-teacher or support teacher in either classroom is the school's own arrangement (FE#1050): warn, never refuse.
  const leadsBoth = (staffId: string, otherId: string) =>
    draft.staff.some((m) => m.staffId === staffId && m.classroomPosition === 'TeacherOfRecord')
    && (byId.has(otherId) ? currentStaff(byId.get(otherId)!) : []).some((m) => m.staffId === staffId && m.classroomPosition === 'TeacherOfRecord');
  const issues: SectionRuleIssue[] = [];
  const seen = new Set<string>();
  for (const b of busy) {
    for (const m of draft.meetings) {
      const key = `${b.reason}|${b.staffId ?? ''}|${m.dayOfWeek}|${m.classPeriodId}`;
      if (!sameSlot(m, b, times) || seen.has(key)) continue;
      seen.add(key);
      const slot = {
        dayOfWeek: m.dayOfWeek, classPeriodId: m.classPeriodId,
        ...(b.classPeriodId !== m.classPeriodId && { otherClassPeriodId: b.classPeriodId }),
      };
      const dayName = DAY_NAMES[m.dayOfWeek];
      const periodName = names.periods?.get(m.classPeriodId);
      const when = `${dayName}${periodName ? `, ${periodName}` : ''}`;
      const named = { dayName, ...(periodName && { periodName }) };
      if (b.reason === 'teacher') {
        const other = byId.get(b.sectionId);
        const who = names.staff?.get(b.staffId as string)?.trim()
          || (other?.primaryTeacherId === b.staffId ? other.primaryTeacherName?.trim() : undefined)
          || undefined;
        issues.push({
          code: 'SECTION_TEACHER_CLASH', severity: leadsBoth(b.staffId as string, b.sectionId) ? 'error' : 'warning', field: 'meetings',
          message: `${who ?? 'A teacher'} already teaches ${b.label} on ${when}.`,
          meta: { ...slot, ...named, staffId: b.staffId as string, ...(who && { staffName: who }), sectionId: b.sectionId },
        });
      } else {
        issues.push({
          code: 'SECTION_ROOM_CLASH', severity: 'error', field: 'locationId',
          message: `The room is already used by ${b.label} on ${when}.`,
          meta: { ...slot, ...named, locationId: (draft.locationId ?? draft.roomId) as string, sectionId: b.sectionId },
        });
      }
    }
  }
  return issues;
}

export function loadWarnings(draft: SectionDraft, sections: readonly CourseSection[], schoolDays: readonly number[]): SectionRuleIssue[] {
  if (draft.meetings.length === 0) return [];
  return draft.staff.flatMap(({ staffId }) => {
    let periods = draft.meetings.length;
    for (const s of sections) {
      if (s.isActive === false || s.sectionId === draft.sectionId || !sameTime(s, draft)) continue;
      if (currentStaff(s).some((m) => m.staffId === staffId)) periods += sectionMeetings(s, schoolDays).length;
    }
    return periods > SECTION_TEACHER_LOAD_LIMIT
      ? [{
          code: 'SECTION_TEACHER_OVERLOADED' as const, severity: 'warning' as const, field: 'staff' as const,
          message: `A teacher would teach ${periods} periods a week.`,
          meta: { staffId, periods, limit: SECTION_TEACHER_LOAD_LIMIT },
        }]
      : [];
  });
}

export function sectionRuleException(issue: SectionRuleIssue): HttpException {
  const body = { code: issue.code, message: issue.message, meta: issue.meta };
  return SECTION_ERROR_HTTP_STATUS[issue.code] === 409 ? new ConflictException(body) : new BadRequestException(body);
}

@Injectable()
export class SectionRulesService {
  private readonly logger = new Logger(SectionRulesService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
    private readonly dataScopeService: DataScopeService,
  ) {}

  async schoolDays(schoolId: string, context: RequestContext): Promise<number[]> {
    const config = await this.identityClient.getSchoolConfiguration(schoolId, this.identityCtx(context));
    const days = (config?.schoolDays ?? []).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
    return days.length ? [...new Set(days)].sort((a, b) => a - b) : DEFAULT_SCHOOL_DAYS;
  }

  /** The school's ClassPeriod times; an unreadable list compares periods by id only, as before. */
  /** Period times and names in one read; empty when the read fails, so periods compare by id and go unnamed. */
  async periodDetails(schoolId: string, context: RequestContext): Promise<{ times: PeriodTimes; names: Map<string, string>; periods: ClassPeriodResponse[] }> {
    try {
      const periods = await this.identityClient.listClassPeriods(schoolId, this.identityCtx(context));
      return { times: periodTimes(periods), names: new Map(periods.map((p) => [p.periodId, p.classPeriodName])), periods };
    } catch (error) {
      this.logger.warn(`section rules: class period times unavailable; comparing periods by id (${error instanceof Error ? error.message : String(error)})`);
      return { times: new Map(), names: new Map(), periods: [] };
    }
  }

  /** Every live classroom of the school in a year, across every page. */
  yearSections(client: Client, context: RequestContext, schoolId: string, academicYearId: string, courseId?: string): Promise<CourseSection[]> {
    return queryEveryPage<CourseSection>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<CourseSection>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), courseId ? `SECTION#${courseId}#` : 'SECTION#', 'begins_with',
        'attribute_exists(courseId) AND academicYearId = :y AND isActive = :true', { ':y': academicYearId, ':true': true },
        undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }

  identifierIssue(
    sections: readonly CourseSection[],
    draft: Pick<SectionDraft, 'sectionId' | 'sectionNumber'>,
    ignoreCase: boolean,
  ): SectionRuleIssue[] {
    const wanted = draft.sectionNumber?.trim();
    if (!wanted) return [];
    const others = sections.filter((s) => s.sectionId !== draft.sectionId);
    const taken = others.find((s) => (ignoreCase ? sameSectionIdentifier(s.sectionNumber, wanted) : s.sectionNumber.trim() === wanted));
    if (!taken) return [];
    return [{
      code: 'SECTION_IDENTIFIER_TAKEN', severity: 'error', field: 'sectionNumber',
      message: `Section number '${wanted}' already exists for this course this year`,
      meta: { existingSectionId: taken.sectionId, suggestion: nextSectionIdentifier(others.map((s) => s.sectionNumber)) },
    }];
  }

  /**
   * The refusals a create or update raises beyond its existing checks. New
   * input issues and the identifier always refuse; the flagged rules refuse
   * only under `acadSectionRules=enforce`.
   */
  async assertSave(
    client: Client,
    context: RequestContext,
    schoolId: string,
    draft: SectionDraft,
    newInputIssues: SectionRuleIssue[],
    legacyDuplicates: string[],
    route: string,
  ): Promise<void> {
    if (newInputIssues.length) throw sectionRuleException(newInputIssues[0]);
    const mode = await academicFlag('acadSectionRules', context.tenantId);
    const flagged = mode === 'warn' || mode === 'enforce';
    if (draft.courseId && draft.academicYearId && draft.sectionNumber !== undefined) {
      const courseSections = await this.yearSections(client, context, schoolId, draft.academicYearId, draft.courseId);
      const exact = this.identifierIssue(courseSections, draft, false);
      if (exact.length) throw sectionRuleException(exact[0]);
      if (flagged) await this.flagged(mode, route, this.identifierIssue(courseSections, draft, true));
    }
    if (!flagged) return;
    const issues: SectionRuleIssue[] = legacyDuplicates.length
      ? [{
          code: 'SECTION_STAFF_DUPLICATE', severity: 'error', field: 'staff',
          message: 'A person is listed more than once on the classroom staff.', meta: { staffIds: legacyDuplicates },
        }]
      : [];
    if (draft.academicYearId && draft.meetings.length && (draft.staff.length || draft.locationId || draft.roomId)) {
      const [sections, schoolDays, { times, names }] = await Promise.all([
        this.yearSections(client, context, schoolId, draft.academicYearId),
        this.schoolDays(schoolId, context),
        this.periodDetails(schoolId, context),
      ]);
      issues.push(...clashIssues(draft, sections, schoolDays, times, { periods: names, staff: staffNames(sections) }).filter((i) => i.severity === 'error'));
    }
    await this.flagged(mode, route, issues);
  }

  private async flagged(mode: string, route: string, issues: SectionRuleIssue[]): Promise<void> {
    for (const issue of issues) {
      this.logger.warn(`section rule: ${issue.code} mode=${mode} route=${route}`);
      if (flaggedRefusal(mode as never, 'AcadSectionRule', { service: 'academics', route, code: issue.code })) {
        throw sectionRuleException(issue);
      }
    }
  }

  /** The dry run behind `POST /academics/sections/check`: every rule, never a write. */
  async check(body: CheckSectionRequestDto, context: RequestContext): Promise<CheckSectionResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const schoolId = body.mode === 'create' ? body.section.schoolId : body.schoolId;
    await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    let existing: CourseSection | undefined;
    if (body.mode === 'update') {
      existing = await this.dynamoDBClient.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, body.sectionId)) ?? undefined;
      if (!existing || !existing.courseId) throw new NotFoundException(`Section ${body.sectionId} not found`);
    }
    const dto = body.section;
    const resolved = resolveStaff(dto, existing ? currentStaff(existing) : []);
    const schoolDays = await this.schoolDays(schoolId, context);
    const draft: SectionDraft = {
      sectionId: existing?.sectionId,
      courseId: existing?.courseId ?? ('courseId' in dto ? dto.courseId : undefined),
      academicYearId: existing?.academicYearId ?? ('academicYearId' in dto ? dto.academicYearId : undefined),
      termId: dto.termId ?? existing?.termId,
      sectionNumber: dto.sectionNumber ?? existing?.sectionNumber,
      staff: resolved.staff,
      locationId: dto.locationId ?? existing?.locationId,
      roomId: dto.roomId ?? existing?.roomId,
      meetings: sectionMeetings(
        dto.meetings
          ? { meetings: dto.meetings }
          : { meetings: dto.classPeriodId && dto.classPeriodId !== existing?.classPeriodId ? [] : existing?.meetings, classPeriodId: dto.classPeriodId ?? existing?.classPeriodId },
        schoolDays,
      ),
      maxEnrollment: dto.maxEnrollment ?? existing?.maxEnrollment,
      enrolled: existing?.currentEnrollment,
    };

    const issues: SectionRuleIssue[] = [
      ...resolved.issues,
      ...(dto.meetings ? meetingIssues(dto.meetings, schoolDays) : []),
      ...effectiveDateIssue('effectiveDate' in dto ? dto.effectiveDate : undefined),
    ];
    if (resolved.legacyDuplicates.length) {
      issues.push({
        code: 'SECTION_STAFF_DUPLICATE', severity: 'error', field: 'staff',
        message: 'A person is listed more than once on the classroom staff.', meta: { staffIds: resolved.legacyDuplicates },
      });
    }
    if (body.mode === 'create' && draft.academicYearId) {
      const years = await this.identityClient.getAcademicYears(schoolId, this.identityCtx(context));
      const year = years.find((y) => y.yearId === draft.academicYearId);
      if (!year || (year.status !== 'active' && year.status !== 'planning')) {
        issues.push({
          code: 'SECTION_YEAR_CLOSED', severity: 'error', field: 'academicYearId',
          message: year ? `The academic year is ${year.status} and takes no new classrooms.` : 'The academic year was not found.',
          meta: { academicYearId: draft.academicYearId, status: year?.status ?? 'not_found' },
        });
      }
    }
    let course: Course | null = null;
    if (draft.courseId) {
      course = await this.dynamoDBClient.getItem<Course>(client, context.tenantId, EntityKeyBuilder.course(schoolId, draft.courseId));
      if (!course || !course.isActive) {
        issues.push({
          code: 'SECTION_COURSE_INACTIVE', severity: 'error', field: 'courseId',
          message: course ? 'The course is inactive.' : 'The course was not found.', meta: { courseId: draft.courseId },
        });
      } else if (course.archived) {
        issues.push({ code: 'COURSE_ARCHIVED', severity: 'error', field: 'courseId', message: 'The course is archived.', meta: { courseId: draft.courseId } });
      }
    }
    const warnings: SectionRuleIssue[] = [];
    if (draft.academicYearId) {
      const [sections, { times, names }] = await Promise.all([
        this.yearSections(client, context, schoolId, draft.academicYearId),
        this.periodDetails(schoolId, context),
      ]);
      if (draft.courseId) issues.push(...this.identifierIssue(sections.filter((s) => s.courseId === draft.courseId), draft, true));
      const clashes = clashIssues(draft, sections, schoolDays, times, { periods: names, staff: staffNames(sections, existing) });
      issues.push(...clashes.filter((i) => i.severity === 'error'));
      warnings.push(...clashes.filter((i) => i.severity === 'warning'), ...loadWarnings(draft, sections, schoolDays));
    }
    if (draft.maxEnrollment !== undefined && draft.enrolled !== undefined && draft.maxEnrollment < draft.enrolled) {
      issues.push({
        code: 'SECTION_CAPACITY_BELOW_ENROLLMENT', severity: 'error', field: 'maxEnrollment',
        message: `${draft.enrolled} students are already in the classroom.`,
        meta: { maxEnrollment: draft.maxEnrollment, enrolled: draft.enrolled },
      });
    }
    if (course?.periodsPerWeek && draft.meetings.length && draft.meetings.length !== course.periodsPerWeek) {
      warnings.push({
        code: 'SECTION_MEETINGS_DIFFER_FROM_COURSE', severity: 'warning', field: 'meetings',
        message: `The course has ${course.periodsPerWeek} periods a week; the classroom meets ${draft.meetings.length}.`,
        meta: { placed: draft.meetings.length, periodsPerWeek: course.periodsPerWeek },
      });
    }
    return { errors: issues, warnings };
  }

  async identifierAvailability(
    query: SectionIdentifierAvailabilityQueryDto,
    context: RequestContext,
  ): Promise<SectionIdentifierAvailabilityResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    await this.dataScopeService.resolveScope(context.userId, query.schoolId, context);
    const sections = (await this.yearSections(client, context, query.schoolId, query.academicYearId, query.courseId))
      .filter((s) => s.sectionId !== query.excludeSectionId);
    const nextIdentifier = nextSectionIdentifier(sections.map((s) => s.sectionNumber));
    if (!query.identifier) return { nextIdentifier };
    const taken = sections.find((s) => sameSectionIdentifier(s.sectionNumber, query.identifier as string));
    return { available: !taken, ...(taken && { existingSectionId: taken.sectionId }), nextIdentifier };
  }

  async availability(query: SectionAvailabilityQueryDto, context: RequestContext): Promise<SectionAvailabilityResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    await this.dataScopeService.resolveScope(context.userId, query.schoolId, context);
    const [sections, schoolDays, periods] = await Promise.all([
      this.yearSections(client, context, query.schoolId, query.academicYearId),
      this.schoolDays(query.schoolId, context),
      this.identityClient.listClassPeriods(query.schoolId, this.identityCtx(context)),
    ]);
    const busy = busyCells(
      { sectionId: query.excludeSectionId, academicYearId: query.academicYearId, termId: query.termId, locationId: query.locationId, staffIds: query.staffIds ?? [] },
      sections,
      schoolDays,
    );
    const times = periodTimes(periods);
    const free = schoolDays.flatMap((dayOfWeek) =>
      periods
        .filter((p) => !busy.some((b) => sameSlot({ dayOfWeek, classPeriodId: p.periodId }, b, times)))
        .map((p) => ({ dayOfWeek, classPeriodId: p.periodId })));
    return {
      schoolDays,
      classPeriods: periods.map((p) => ({ classPeriodId: p.periodId, classPeriodName: p.classPeriodName })),
      busy,
      free,
    };
  }

  /** What belongs to a classroom, for the edit page: students, attendance days, marks, classwork. */
  async impact(sectionId: string, schoolId: string, context: RequestContext): Promise<SectionImpactResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const section = await this.dynamoDBClient.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
    if (!section || !section.courseId) throw new NotFoundException(`Section ${sectionId} not found`);
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!this.dataScopeService.isSectionInScope(scope, sectionId)) throw new NotFoundException(`Section ${sectionId} not found`);
    const schoolScope = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const [taken, gradeRecords, classworkItems] = await Promise.all([
      queryEveryPage<SectionAttendanceTaken>(async (startKey, limit) => {
        const page = await this.dynamoDBClient.query<SectionAttendanceTaken>(
          client, context.tenantId, 'SEC_ATTEND_TAKEN#', 'sectionId = :s AND schoolId = :school', { ':s': sectionId, ':school': schoolId },
          undefined, limit, startKey,
        );
        return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
      }),
      this.dynamoDBClient.countGSI(client, 'GSI1', schoolScope, `GRADE#${section.courseId}#`, 'begins_with', 'sectionId = :s', { ':s': sectionId }),
      this.dynamoDBClient.countGSI(client, 'GSI1', schoolScope, `CLASSWORK#${sectionId}#`, 'begins_with'),
    ]);
    const firstRecordDate = taken.map((t) => t.date).sort()[0];
    return {
      sectionId,
      enrolledStudents: section.currentEnrollment ?? 0,
      attendanceDays: taken.length,
      gradeRecords,
      classworkItems,
      identifierLocked: taken.length > 0 || gradeRecords > 0,
      ...(firstRecordDate && { firstRecordDate }),
    };
  }

  private identityCtx(context: RequestContext) {
    return { userId: context.userId, jwtToken: context.jwtToken, tenantId: context.tenantId };
  }
}
