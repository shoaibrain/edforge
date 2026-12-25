/**
 * R4B-11 (#1627 item 12) — one day's timetable, in order, with times:
 * `GET /academics/sections?schoolId=&view=timetable&date=&(teacher=me|staffId=|studentId=|sectionId=|scope=school)`.
 * `scope=school&cover=needed` is only the periods with no teacher (#1893):
 * every teacher of the classroom on approved leave and no substitute named.
 *
 * Schedule model A: classrooms meet in standalone ClassPeriods; the date's
 * bell (identity's shift profile) is the per-day timing of those periods. A
 * meeting whose period the date's bell leaves out (a half day) does not take
 * place. Meetings honour `meetingHistory`, staff honour `staffHistory`, and
 * single-day cover comes from approved leave naming a substitute.
 *
 * Request budget: one sections read (every page), one shift-profile call,
 * one leave call and one batch get of the attendance markers; on a day with
 * grade bells (#1638 B3/B5), one more batch get of the classrooms' courses,
 * whose grades pick each classroom's bell.
 */
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, ConflictException } from '@nestjs/common';
import type {
  SectionTimetableQueryDto,
  SectionTimetableRangeQueryDto,
  SectionTimetableRangeResponseDto,
  TimetableOccurrenceDto,
  SectionTimetableResponseDto,
  TeacherLoadDto,
  TimetableCoverDto,
  TimetableCoverNeededDto,
  TimetablePeriodDto,
} from '@aibrains/shared-types';
import { TIMETABLE_PAGE_DEFAULT, TIMETABLE_PAGE_MAX, isGradeInList } from '@aibrains/shared-types';
import { academicFlagOn, decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import {
  IdentityClientService,
  type LeaveCoverRow,
  type ShiftBell,
  type ShiftBellPeriod,
  type ShiftDay,
} from '../common/services/identity-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Course, CourseSection } from '../common/entities/course.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import type { SectionAttendanceTaken } from '../common/entities/section-attendance-taken.entity';
import { meetingsOn } from '../common/school-calendar';
import { SectionRulesService } from './section-rules.service';
import { staffOnDate, teachingRoleOnDate } from './section-staff';
import { gradeOf, sectionLetter } from './class-teachers';
import { readCoverLinks, type CoverLinkRow } from './cover-offer.entity';

export interface TimetableInputs {
  date: string;
  /** null when identity's shift profile could not be read or had no row for the date. */
  day: ShiftDay | null;
  /** The school week, used only for a legacy single-period classroom when the day's status is unknown. */
  schoolWeek: readonly number[];
  sections: readonly CourseSection[];
  /** Approved leave on the date; undefined when the leave read failed. */
  leave: readonly LeaveCoverRow[] | undefined;
  /** #1638 B3/B5 — each classroom's course grades, read only when the day has grade bells. */
  gradesBySection?: ReadonlyMap<string, readonly string[]>;
  /** #2392 — accepted one-day cover of single periods (`acadCoverOffers`); wins over leave cover for its period. */
  coverLinks?: readonly CoverLinkRow[];
  /** Who the timetable is for: a staff member (taught + covered), classrooms chosen by id, or the whole school. */
  subject: { staffId: string } | { sectionIds: ReadonlySet<string> } | { school: true };
}

const nullsLast = (a: string | null, b: string | null) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? -1 : 1);

const label = (s: CourseSection) => s.sectionName?.trim() || [s.sectionNumber, s.courseName].filter(Boolean).join(' ');

/**
 * Approved leave of a member of the classroom's staff on the date that names a substitute; the teacher of record's
 * first. With `classPeriodId`, a substitute named for that very period wins over one named for the whole leave.
 */
export function coverFor(section: CourseSection, date: string, leave: readonly LeaveCoverRow[], classPeriodId?: string): TimetableCoverDto | null {
  const staff = staffOnDate(section, date);
  const onDate = leave.filter((l) => l.startDate <= date && date <= l.endDate && staff.some((s) => s.staffId === l.staffId));
  const preferred = <T extends LeaveCoverRow>(rows: T[]) => rows.find((l) => teachingRoleOnDate(section, l.staffId, date) === 'primary') ?? rows[0];
  const named = classPeriodId === undefined ? [] : onDate.flatMap((l) => {
    const own = l.classCover?.find((c) => c.date === date && c.sectionId === section.sectionId && c.classPeriodId === classPeriodId);
    return own ? [{ ...l, substituteStaffId: own.substituteStaffId, substituteName: own.substituteName }] : [];
  });
  const pick = preferred(named.length > 0 ? named : onDate.filter((l) => l.substituteStaffId));
  if (!pick?.substituteStaffId) return null;
  return {
    substituteStaffId: pick.substituteStaffId,
    ...(pick.substituteName && { substituteName: pick.substituteName }),
    ...(pick.leaveId && { leaveId: pick.leaveId }),
    absentStaffId: pick.staffId,
  };
}

/**
 * #1893 — the classroom has no teacher on the date: it has teachers (record
 * or co) and every one of them is on approved leave, with no leave naming a
 * substitute. The teacher of record's leave is the one named.
 */
export function coverNeededFor(section: CourseSection, date: string, leave: readonly LeaveCoverRow[]): TimetableCoverNeededDto | null {
  const teachers = [...new Set(staffOnDate(section, date).map((m) => m.staffId))]
    .filter((id) => { const role = teachingRoleOnDate(section, id, date); return role === 'primary' || role === 'co'; });
  if (teachers.length === 0) return null;
  const onDate = leave.filter((l) => l.startDate <= date && date <= l.endDate && teachers.includes(l.staffId));
  if (onDate.some((l) => l.substituteStaffId)) return null;
  if (!teachers.every((id) => onDate.some((l) => l.staffId === id))) return null;
  const pick = onDate.find((l) => teachingRoleOnDate(section, l.staffId, date) === 'primary') ?? onDate[0];
  return {
    absentStaffId: pick.staffId,
    ...(pick.staffName && { absentName: pick.staffName }),
    ...(pick.leaveId && { leaveId: pick.leaveId }),
  };
}

/** The day's periods for the subject, ordered by start time, else by the bell's order; `attendanceTaken` is filled by the caller. */
export function buildTimetablePeriods(input: TimetableInputs): TimetablePeriodDto[] {
  const { date, day, sections, leave, subject } = input;
  if (day?.isInstructionalDay === false) return [];
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  const week = day?.isInstructionalDay === true ? [weekday] : input.schoolWeek;
  const periodsOf = new Map<ShiftBell | null, Map<string, ShiftBellPeriod>>();
  const bellPeriodsFor = (s: CourseSection) => {
    const bell = bellFor(day, input.gradesBySection?.get(s.sectionId) ?? []);
    let map = periodsOf.get(bell);
    if (!map) {
      map = new Map();
      for (const p of bell?.periods ?? []) if (p.classPeriodId && !map.has(p.classPeriodId)) map.set(p.classPeriodId, p);
      periodsOf.set(bell, map);
    }
    return map;
  };

  const rows: Array<{ period: Omit<TimetablePeriodDto, 'order'>; bellOrder: number }> = [];
  for (const s of sections) {
    const needed = leave ? coverNeededFor(s, date, leave) : null;
    const onClass = 'school' in subject
      || ('staffId' in subject
        ? teachingRoleOnDate(s, subject.staffId, date) !== null
        : subject.sectionIds.has(s.sectionId));
    const links = input.coverLinks?.filter((l) => l.sectionId === s.sectionId) ?? [];
    const staff = [...new Set(staffOnDate(s, date).map((m) => m.staffId))].map((staffId) => ({
      staffId,
      ...(staffId === s.primaryTeacherId && s.primaryTeacherName && { name: s.primaryTeacherName }),
      role: teachingRoleOnDate(s, staffId, date) ?? 'staff',
    }));
    const bellPeriods = bellPeriodsFor(s);
    for (const m of meetingsOn(s, date, week) ?? []) {
      if (m.dayOfWeek !== weekday) continue;
      const link = links.find((l) => l.classPeriodId === m.classPeriodId);
      const cover = leave ? coverFor(s, date, leave, m.classPeriodId) : null;
      // A substitute who is not otherwise on the classroom sees only the periods they cover.
      if (!onClass && (!('staffId' in subject) || (link ? link.staffId : cover?.substituteStaffId) !== subject.staffId)) continue;
      const bp = bellPeriods.get(m.classPeriodId);
      if (bellPeriods.size > 0 && !bp) continue;
      rows.push({
        bellOrder: bp?.order ?? Number.MAX_SAFE_INTEGER,
        period: {
          classPeriodId: m.classPeriodId,
          periodName: bp?.name ?? (m.classPeriodId === s.classPeriodId ? s.periodName ?? null : null),
          startTime: bp?.startTime ?? null,
          endTime: bp?.endTime ?? null,
          sectionId: s.sectionId,
          sectionName: label(s),
          courseName: s.courseName ?? null,
          room: s.locationRoomNumber || s.roomNumber || null,
          staff,
          cover: link ? linkCover(link, s, date) : cover,
          coverNeeded: link || cover ? null : needed,
          attendanceTaken: null,
        },
      });
    }
  }
  rows.sort((a, b) =>
    nullsLast(a.period.startTime, b.period.startTime)
    || a.bellOrder - b.bellOrder
    || nullsLast(a.period.periodName, b.period.periodName)
    || a.period.sectionName.localeCompare(b.period.sectionName));
  return rows.map((r, i) => ({ order: i + 1, ...r.period }));
}

/** #2392 — an accepted cover offer as the period's cover; the absent teacher is the one the offer named, else the teacher of record. */
function linkCover(link: CoverLinkRow, s: CourseSection, date: string): TimetableCoverDto {
  const absent = link.absentStaffId
    ?? staffOnDate(s, date).find((m) => teachingRoleOnDate(s, m.staffId, date) === 'primary')?.staffId;
  return {
    substituteStaffId: link.staffId,
    ...(link.staffName && { substituteName: link.staffName }),
    ...(absent && { absentStaffId: absent }),
  };
}

/**
 * #1638 B3/B5 — the bell a classroom follows: the grade bell holding the first
 * of its course's grades that has one, else the school-wide bell.
 */
export function bellFor(day: ShiftDay | null, grades: readonly string[]): ShiftBell | null {
  for (const grade of grades) {
    const own = day?.gradeBells?.find((g) => isGradeInList(grade, g.gradeLevels));
    if (own) return own.bell;
  }
  return day?.bell ?? null;
}

/**
 * Each teacher's periods in the day: primary and co-teaching counted as taught
 * unless covered, a substitute's as covering. A co-teacher who also covers the
 * absent teacher counts the period once, as covering.
 */
export function teacherLoadOf(periods: readonly TimetablePeriodDto[]): TeacherLoadDto[] {
  const load = new Map<string, TeacherLoadDto>();
  const of = (staffId: string, name?: string) => {
    let row = load.get(staffId);
    if (!row) load.set(staffId, (row = { staffId, periods: 0, covering: 0 }));
    if (name && !row.name) row.name = name;
    return row;
  };
  for (const p of periods) {
    for (const m of p.staff) {
      if (m.role === 'staff' || m.staffId === p.cover?.absentStaffId || m.staffId === p.cover?.substituteStaffId) continue;
      of(m.staffId, m.name).periods++;
    }
    if (p.cover) of(p.cover.substituteStaffId, p.cover.substituteName).covering++;
  }
  return [...load.values()].sort((a, b) => b.periods + b.covering - (a.periods + a.covering) || a.staffId.localeCompare(b.staffId));
}

const nextDay = (date: string): string => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

function decodeDate(cursor: string): string {
  try {
    const d = (JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { d?: unknown }).d;
    if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  } catch {
    // fall through
  }
  throw new BadRequestException({ code: 'INVALID_TIMETABLE_QUERY', message: 'Invalid cursor', meta: { fields: ['cursor'] } });
}

const encodeOffset = (offset: number) => Buffer.from(JSON.stringify({ o: offset })).toString('base64url');

function decodeOffset(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const o = (JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { o?: unknown }).o;
    if (typeof o === 'number' && Number.isInteger(o) && o >= 0) return o;
  } catch {
    // fall through
  }
  throw new BadRequestException({ code: 'INVALID_TIMETABLE_QUERY', message: 'Invalid cursor', meta: { fields: ['cursor'] } });
}

@Injectable()
export class SectionTimetableService {
  private readonly logger = new Logger(SectionTimetableService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
    private readonly dataScopeService: DataScopeService,
    private readonly sectionRules: SectionRulesService,
  ) {}

  /**
   * #1651 — the timetable over a date range, one occurrence per meeting, paged
   * by days. Each day is the day read; a parent or student gets the classes of
   * their linked children without cover or attendance markers.
   */
  async timetableRange(query: SectionTimetableRangeQueryDto, context: RequestContext): Promise<SectionTimetableRangeResponseDto> {
    const { schoolId } = query;
    if (query.staffId && !(await academicFlagOn('acadLeaveSheetReads', context.tenantId))) {
      throw new ConflictException({ code: 'TIMETABLE_STAFF_RANGE_DISABLED', message: "A staff member's timetable over several days is not turned on for this school" });
    }
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    const portal = scope.type === 'student';
    if (query.staffId && portal) {
      throw new ForbiddenException({ code: 'TIMETABLE_STAFF_ONLY', message: 'The timetable read is for school staff.' });
    }
    if (query.scope === 'school' && scope.type !== 'school') {
      throw new ForbiddenException({ code: 'TIMETABLE_SCOPE', message: "The whole school's timetable needs a school-wide role." });
    }
    const first = query.cursor ? decodeDate(query.cursor) : query.from;
    if (first < query.from || first > query.to) {
      throw new BadRequestException({ code: 'INVALID_TIMETABLE_QUERY', message: 'Invalid cursor', meta: { fields: ['cursor'] } });
    }
    const dayCount = query.limit ?? 7;
    const dates: string[] = [];
    for (let d = first; d <= query.to && dates.length < dayCount; d = nextDay(d)) dates.push(d);
    const students = portal ? scope.studentIds ?? [] : [undefined];

    const items: TimetableOccurrenceDto[] = [];
    const nonSchoolDates: string[] = [];
    for (const date of dates) {
      let schoolDay = true;
      for (const studentId of students) {
        const day = await this.dayFor(query, date, context, studentId);
        if (day.isSchoolDay === false) schoolDay = false;
        for (const p of day.periods) {
          items.push({ ...p, date, ...(studentId && { studentId }), ...(portal && { cover: null, coverNeeded: null, attendanceTaken: null }) });
        }
      }
      if (!schoolDay) nonSchoolDates.push(date);
    }
    const next = dates.length === dayCount ? nextDay(dates[dates.length - 1]) : null;
    return {
      schoolId,
      from: query.from,
      to: query.to,
      scope: query.scope ?? 'staff',
      items,
      nonSchoolDates,
      ...(next && next <= query.to && { nextCursor: Buffer.from(JSON.stringify({ d: next })).toString('base64url') }),
    };
  }

  private async dayFor(
    query: SectionTimetableRangeQueryDto,
    date: string,
    context: RequestContext,
    studentId: string | undefined,
  ): Promise<SectionTimetableResponseDto> {
    const base = { schoolId: query.schoolId, view: 'timetable' as const, date, ...(query.academicYearId && { academicYearId: query.academicYearId }) };
    if (query.scope === 'school') {
      const periods: SectionTimetableResponseDto['periods'] = [];
      let cursor: string | undefined;
      let isSchoolDay: boolean | null = true;
      do {
        const page = await this.timetable({ ...base, scope: 'school', limit: TIMETABLE_PAGE_MAX, ...(cursor && { cursor }) }, context);
        isSchoolDay = page.isSchoolDay;
        periods.push(...page.periods);
        cursor = page.nextCursor;
      } while (cursor);
      return { date, schoolId: query.schoolId, isSchoolDay, bell: null, periods };
    }
    if (query.staffId) return this.timetable({ ...base, staffId: query.staffId }, context);
    return this.timetable(studentId ? { ...base, studentId } : { ...base, teacher: 'me' }, context, studentId);
  }

  async timetable(query: SectionTimetableQueryDto, context: RequestContext, portalStudentId?: string): Promise<SectionTimetableResponseDto> {
    const { schoolId } = query;
    const date = query.date ?? localIsoDate(await this.identityClient.getTenantTimezone(context));
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (scope.type === 'student' && !portalStudentId) throw new ForbiddenException({ code: 'TIMETABLE_STAFF_ONLY', message: 'The timetable read is for school staff.' });
    const leader = scope.type === 'school';
    const wholeSchool = query.scope === 'school';
    if (wholeSchool && !leader) {
      throw new ForbiddenException({ code: 'TIMETABLE_SCOPE', message: "The whole school's timetable needs a school-wide role." });
    }
    const offset = wholeSchool ? decodeOffset(query.cursor) : 0;
    if (query.classOf && !(await academicFlagOn('acadClassDay', context.tenantId))) {
      throw new NotFoundException({ code: 'CLASS_DAY_DISABLED', message: "A class's day is not turned on for this school", meta: { flag: 'acadClassDay' } });
    }

    let staffId: string | undefined;
    if (query.teacher === 'me' || (query.staffId && !leader)) {
      const own = await this.identityClient.getOwnStaffId(context.userId, context);
      if (query.staffId && query.staffId !== own.staffId) {
        throw new ForbiddenException({ code: 'TIMETABLE_SCOPE', message: "Another staff member's timetable needs a school-wide role." });
      }
      staffId = own.staffId;
    } else if (query.staffId) {
      staffId = query.staffId;
    }
    if (query.studentId && !leader && query.studentId !== portalStudentId) {
      throw new ForbiddenException({ code: 'TIMETABLE_SCOPE', message: "A student's timetable needs a school-wide role." });
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [shift, sections, enrolled] = await Promise.all([
      this.identityClient.getShiftDay(schoolId, date, context).then(
        (day) => ({ day, noCalendarRow: day === null }),
        (error) => {
          this.logger.warn(`timetable: shift profile unavailable; times null (${error instanceof Error ? error.message : String(error)})`);
          return { day: null, noCalendarRow: false };
        },
      ),
      query.classOf ? this.classRooms(client, context, schoolId, query.classOf, date, leader) : this.readSections(client, context, query, date, staffId, scope),
      query.studentId ? this.studentSectionIds(client, context, schoolId, query.studentId, date, query.academicYearId) : Promise.resolve(undefined),
    ]);
    const day = shift.day;
    const known = day?.isInstructionalDay ?? null;
    // Unresolved day: the school week places legacy single-period classrooms, and, when the date simply has no
    // calendar row (identity's 404), decides whether it is a school day, as the school calendar does.
    const schoolWeek = known === null ? await this.sectionRules.schoolDays(schoolId, context).catch(() => null) : [];
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    const isSchoolDay = known ?? (shift.noCalendarRow && schoolWeek ? schoolWeek.includes(weekday) : null);
    const base = { date, schoolId, isSchoolDay, bell: day?.bell ? { bellScheduleId: day.bell.bellScheduleId, name: day.bell.name, dayType: day.bell.dayType, source: day.bell.source } : null };
    if (isSchoolDay === false) return { ...base, bell: null, periods: [] };

    const subject: TimetableInputs['subject'] = wholeSchool
      ? { school: true }
      : staffId
        ? { staffId }
        : { sectionIds: new Set<string>(query.classOf ? sections.map((s) => s.sectionId) : enrolled ?? (query.sectionId ? [query.sectionId] : [])) };
    const candidates = !('sectionIds' in subject) || subject.sectionIds.size > 0 ? sections : [];
    if (candidates.length === 0) return { ...base, periods: [], ...(wholeSchool && { teacherLoad: [] }) };

    const involvingMe = query.teacher === 'me' || !leader;
    const leave = portalStudentId ? undefined : await this.identityClient.listApprovedLeave(schoolId, { from: date, to: date, ...(involvingMe && (query.classOf ? { view: 'cover' as const } : { involving: 'me' as const })) }, context).then(
      (r) => (r.truncated ? undefined : r.rows),
      (error) => {
        this.logger.warn(`timetable: leave unavailable; cover null (${error instanceof Error ? error.message : String(error)})`);
        return undefined;
      },
    );
    const gradesBySection = day?.gradeBells?.length ? await this.courseGrades(client, context, schoolId, candidates) : undefined;
    const coverLinks = portalStudentId ? undefined : await this.coverLinks(client, context, schoolId, date);
    const built = buildTimetablePeriods({ date, day, schoolWeek: schoolWeek ?? [], sections: candidates, leave, subject, gradesBySection, coverLinks });
    const all = query.cover === 'needed' ? built.filter((p) => p.coverNeeded) : built;
    const limit = query.limit ?? TIMETABLE_PAGE_DEFAULT;
    const draft = wholeSchool ? all.slice(offset, offset + limit) : all;
    const page = wholeSchool
      ? { teacherLoad: teacherLoadOf(built), ...(offset + limit < all.length && { nextCursor: encodeOffset(offset + limit) }) }
      : {};
    const taken = await this.attendanceTaken(client, context, date, [...new Set(draft.map((p) => p.sectionId))]);
    const periods = draft.map((p) => ({ ...p, attendanceTaken: taken ? taken.has(p.sectionId) : null }));
    this.logger.log(`timetable: periods=${periods.length} sections=${candidates.length} bell=${base.bell?.source ?? 'none'} cover=${leave ? 'read' : 'unavailable'}`);
    return { ...base, periods, ...page, ...(leave === undefined && !portalStudentId && { coverUnavailable: true as const }) };
  }

  /**
   * The open classrooms of the class `sectionId` belongs to. A class is the classrooms of one
   * grade, section letter and year; a classroom with no grade stands alone. Outside leadership,
   * only someone who teaches one of them may read it.
   */
  private async classRooms(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    schoolId: string,
    sectionId: string,
    date: string,
    leader: boolean,
  ): Promise<CourseSection[]> {
    const open = (s: CourseSection) =>
      (s.entityType ?? 'SECTION') === 'SECTION' && !!s.courseId && s.isActive !== false
      && !(s.status === 'closed' && (!s.endDate || s.endDate < date));
    const target = await this.dynamoDBClient.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
    if (!target || !open(target)) throw new NotFoundException('Classroom not found');
    const all = (await queryEveryPage<CourseSection>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.queryGSI<CourseSection>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), 'SECTION#', 'begins_with',
        'attribute_exists(courseId) AND isActive = :live AND academicYearId = :year',
        { ':live': true, ':year': target.academicYearId },
        undefined, pageSize, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    })).filter(open);
    const grades = await this.courseGrades(client, context, schoolId, [target, ...all.filter((s) => !s.gradeLevel)]);
    const classKey = (s: CourseSection) => {
      const grade = gradeOf(s, grades.get(s.sectionId) ?? []);
      return grade ? `${grade}|${sectionLetter(s.sectionNumber ?? '', grade, s.courseName)}` : s.sectionId;
    };
    const key = classKey(target);
    const rooms = all.filter((s) => classKey(s) === key);
    if (!leader) {
      const { staffId } = await this.identityClient.getOwnStaffId(context.userId, context);
      if (!staffId || !rooms.some((s) => teachingRoleOnDate(s, staffId, date) !== null)) {
        throw new ForbiddenException({ code: 'TIMETABLE_SCOPE', message: "A class's day is read by its teachers and school leaders." });
      }
    }
    return rooms;
  }

  private async readSections(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    query: SectionTimetableQueryDto,
    date: string,
    staffId: string | undefined,
    scope: Awaited<ReturnType<DataScopeService['resolveScope']>>,
  ): Promise<CourseSection[]> {
    const live = (s: CourseSection) =>
      (s.entityType ?? 'SECTION') === 'SECTION' && !!s.courseId && s.isActive !== false
      && !(s.status === 'closed' && (!s.endDate || s.endDate < date));
    if (query.sectionId) {
      const s = await this.dynamoDBClient.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(query.schoolId, query.sectionId));
      if (!s || !live(s) || !this.dataScopeService.isSectionInScope(scope, s.sectionId)) {
        throw new NotFoundException(`Section ${query.sectionId} not found`);
      }
      return [s];
    }
    if ((query.teacher === 'me' || query.staffId) && !staffId) return [];
    const year = query.academicYearId;
    const rows = await queryEveryPage<CourseSection>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.queryGSI<CourseSection>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, query.schoolId), 'SECTION#', 'begins_with',
        `attribute_exists(courseId) AND isActive = :live${year ? ' AND academicYearId = :year' : ''}`,
        { ':live': true, ...(year && { ':year': year }) },
        undefined, pageSize, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    return rows.filter(live);
  }

  /** #2392 — the day's accepted cover links, while `acadCoverOffers` is on; unreadable links leave leave-based cover alone. */
  private async coverLinks(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    schoolId: string,
    date: string,
  ): Promise<CoverLinkRow[] | undefined> {
    if (!(await academicFlagOn('acadCoverOffers', context.tenantId))) return undefined;
    try {
      return await readCoverLinks(this.dynamoDBClient, client, context.tenantId, schoolId, date);
    } catch (error) {
      this.logger.warn(`timetable: cover links unavailable (${error instanceof Error ? error.message : String(error)})`);
      return undefined;
    }
  }

  /** The classrooms the student belonged to on the date at this school (StudentSectionAssociation begin/end). */
  private async studentSectionIds(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    schoolId: string,
    studentId: string,
    date: string,
    academicYearId?: string,
  ): Promise<string[]> {
    const rows = await queryEveryPage<SectionEnrollment>(async (startKey, pageSize) => {
      const r = await this.dynamoDBClient.queryGSI<SectionEnrollment>(
        client, 'GSI2', studentId, `SEC_ENROLL#${academicYearId ? `${academicYearId}#` : ''}`, 'begins_with',
        'tenantId = :tenantId AND schoolId = :schoolId', { ':tenantId': context.tenantId, ':schoolId': schoolId },
        undefined, pageSize, true, startKey,
      );
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    return rows
      .filter((e) => {
        const begin = (e.beginDate ?? e.enrolledAt)?.slice(0, 10);
        if (begin && begin > date) return false;
        if (e.endDate) return e.endDate >= date;
        return e.isActive !== false;
      })
      .map((e) => e.sectionId);
  }

  /** One batch get of the classrooms' courses; a classroom whose course cannot be read follows the school-wide bell. */
  private async courseGrades(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    schoolId: string,
    sections: readonly CourseSection[],
  ): Promise<Map<string, readonly string[]>> {
    const courseIds = [...new Set(sections.map((s) => s.courseId).filter((id): id is string => !!id))];
    const out = new Map<string, readonly string[]>();
    if (courseIds.length === 0) return out;
    try {
      const courses = await this.dynamoDBClient.batchGetItems<Course>(
        client,
        courseIds.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.course(schoolId, id) })),
      );
      const grades = new Map(courses.map((c) => [c.courseId, c.gradeLevels ?? []]));
      for (const s of sections) out.set(s.sectionId, grades.get(s.courseId) ?? []);
    } catch (error) {
      this.logger.warn(`timetable: course grades unavailable; school-wide bell used (${error instanceof Error ? error.message : String(error)})`);
    }
    return out;
  }

  private async attendanceTaken(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    date: string,
    sectionIds: string[],
  ): Promise<Set<string> | undefined> {
    if (sectionIds.length === 0) return new Set();
    try {
      const markers = await this.dynamoDBClient.batchGetItems<SectionAttendanceTaken>(
        client,
        sectionIds.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.sectionAttendanceTaken(date, id) })),
      );
      return new Set(markers.map((m) => m.sectionId));
    } catch (error) {
      this.logger.warn(`timetable: attendance markers unavailable (${error instanceof Error ? error.message : String(error)})`);
      return undefined;
    }
  }
}
