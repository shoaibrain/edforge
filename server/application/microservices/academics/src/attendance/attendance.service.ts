/**
 * Attendance Service - Daily attendance tracking
 *
 * Sprint 1 improvements:
 * - Task 1.1: totalStudents uses enrollment count, not record count
 * - Task 1.2: tardy/late normalization, remote status handling
 * - Task 1.4: studentName via cached batch resolution (Option C hybrid)
 * - Task 1.6: byGradeLevel computed from enrollment data
 * - Task 1.7: Parallelized trend queries (batches of 10)
 * - Task 1.8: Optimized alerts with batch queries + trend computation
 * - Task 1.10-1.11: getAttendanceOverview aggregate endpoint
 */

import {
  Injectable,
  Logger,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ResolveSchoolDayDto, WatchListRules } from '@aibrains/shared-types';
import { countedStatus, isHalfDay, markHalfDays, type SchoolDayLike } from './counted-day';
import { expectedAbsenceStanding, measureAbsence } from './absence-measure';
import { DayStateKeys, seedDayState, type DayState } from '../attendance-day/day-state';
import { planSchoolDayResolution } from './school-day-resolution';
import { QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { bareAbsences, dayKey, followUpItems, sortFollowUps, FOLLOW_UP_DAYS_DEFAULT, FOLLOW_UP_DAYS_MAX, FOLLOW_UP_ROLES, type FollowUpItem, type FollowUpsResponse } from './follow-ups';
import { decodeKey, encodeKey, localIsoDate, queryEveryPage, academicFlagOn } from '@app/common-utils';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService, type DataScope } from '../common/services/data-scope.service';
import { filterByWorkScope } from '../common/services/work-scope';
import { AttendancePolicyResolverService } from './attendance-policy-resolver.service';
import { drainSectionAttendanceForDate, granularStudentSets, drainStudentSectionAttendance, granularDateSets } from '../common/services/section-attendance-granular.util';
import {
  SchoolAttendance,
  SCHOOL_DAY_FIELDS,
} from '../common/entities/school-attendance.entity';
import { openSchoolDays, type DayReader } from '../common/services/attendance-day-sheet';
import { Enrollment } from '../common/entities/enrollment.entity';
import { CourseSection } from '../common/entities/course.entity';
import { sectionOperational } from '../common/section-operational';
import { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { SectionAttendance } from '../common/entities/section-attendance.entity';
import type { SectionAttendanceTaken } from '../common/entities/section-attendance-taken.entity';
import { Student } from '../common/entities/student.entity';
import {
  EntityKeyBuilder,
  GSIKeyBuilder,
  RequestContext,
  PaginatedResult,
} from '../common/entities/base.entity';
import {
  AttendanceResponseDto,
  ChronicAbsenceResponseDto,
  DailyAttendanceSummaryDto,
  attendanceStatusSchema,
  StudentAttendanceSummaryDto, ResultCardAttendanceDto,
  StudentListAttendanceRateDto,
  PresenceLockResponseDto,
  attendanceRateWeight,
  attendanceRate,
  percent,
  studentAttendanceMetrics,
  sumAttendanceMetrics,
  absenceStanding,
  chronicDayWeight,
  MIN_RECORDED_SCHOOL_DAYS,
  PLATFORM_ATTENDANCE_COUNTING_POLICY,
  type AttendanceCountingPolicy,
  type AttendancePolicy,
  type SchoolCalendarDay,
  type AttendanceBreakdownsDto as AttendanceBreakdowns,
  expectedDatesFor,
  resolveAttendanceMembership,
  type MembershipSpan,
  STUDENT_LEAVE_MAX_DAYS,
} from '@aibrains/shared-types';
import {
  attendanceEntityToDto,
} from '../common/mappers';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { calendarMonthOf, meetsOn } from '../common/school-calendar';
import { registersToRemind, type RegisterReminderTarget } from './register-reminders';
import { assertAttendanceDate, identityAttendanceDateReads } from '../common/attendance-date';
import { SchoolCalendarService } from '../common/services/school-calendar.service';
import { listAttendance } from './attendance-list';
import { withoutStaffNotes } from '../common/mappers/enrollment.mapper';
import { PeopleGroupsService } from '../people-tags/people-groups.service';
import { attendanceDue } from './attendance-due';
import { attendanceBacklog } from './attendance-backlog';
import type { AttendanceBacklogResponseDto, AttendanceListItemDto, AttendanceListQueryDto, AttendanceStreakDto } from '@aibrains/shared-types';
import { attendanceStreaks } from './attendance-streaks';
import { associationCoversDate, enrollmentCoversDate } from '../sections/roster-as-of';

const POLICY_CACHE_TTL_MS = 60_000;
const STUDENT_RATES_CACHE_TTL_MS = 60_000;
const STUDENT_RATES_CACHE_MAX_SIZE = 50;
export const MAX_STUDENT_RATES_WINDOW_DAYS = 366;
/** A school year; a longer trend is refused rather than cut. */
const MAX_TREND_DAYS = 366;

interface SectionCompletion {
  totalSections: number;
  sectionsWithAttendance: number;
  sections: Array<{
    sectionId: string;
    sectionNumber: string;
    courseName: string;
    studentCount: number;
    recordedCount: number;
    presentCount?: number;
    isComplete: boolean;
    takenBy?: string;
    takenAt?: string;
    /** ACAD-7.B08: the classroom meets on the date (school day + timetable); absent with no timetable. */
    meetsToday?: boolean;
    keepsDailyRegister?: boolean;
    /** The classroom is due to register that day (POL-A5 under acadRegisterSections, else the school's attendance policy). */
    expected?: boolean;
  }>;
  /** The classroom reads failed; the counts are not zero, they are unknown. */
  unavailable?: true;
}

// In-memory overview cache entry
interface OverviewCacheEntry {
  data: any;
  cachedAt: number;
}

// In-memory student name cache entry (Option C: hybrid denormalization)
interface StudentNameCacheEntry {
  name: string;
  cachedAt: number;
}

const OVERVIEW_CACHE_TTL_MS = 60 * 1000; // 60 seconds
const STUDENT_NAME_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * ACAD-7.B07 (#1247.6) — attendance by each student's own grade and by weekday
 * over the school's own week (plus any weekday with an instructional make-up
 * day), on the window's instructional days. Each rate is
 * attended ÷ recorded under the school's counting policy (ACAD-1.B10), never
 * ÷ enrolled; a group with no recorded day has a null rate, not 0.
 */
export function attendanceBreakdowns(
  records: ReadonlyArray<Pick<SchoolAttendance, 'studentId' | 'date' | 'status'>>,
  grades: ReadonlyMap<string, string>,
  days: ReadonlyArray<SchoolCalendarDay>,
  schoolWeek: readonly number[],
  policy: AttendanceCountingPolicy,
): AttendanceBreakdowns {
  const schoolDay = new Map(days.filter((d) => d.isInstructionalDay).map((d) => [d.date, d.weekday]));
  const counted = records.filter((r) => schoolDay.has(r.date) && grades.has(r.studentId));
  const group = <K>(key: (r: (typeof counted)[number]) => K) => {
    const out = new Map<K, typeof counted>();
    for (const r of counted) {
      const k = key(r);
      const list = out.get(k);
      if (list) list.push(r);
      else out.set(k, [r]);
    }
    return out;
  };
  const weigh = (rs: typeof counted) => {
    const w = weighSchoolDays(rs, policy);
    return { attended: round1(w.attended), recorded: w.recorded, rate: w.recorded ? w.rate : null };
  };

  const byGradeRecords = group((r) => grades.get(r.studentId) as string);
  const gradeStudents = new Map<string, number>();
  for (const g of grades.values()) gradeStudents.set(g, (gradeStudents.get(g) ?? 0) + 1);
  const byGrade = [...gradeStudents.keys()].sort().map((gradeLevel) => ({
    gradeLevel, students: gradeStudents.get(gradeLevel) ?? 0, ...weigh(byGradeRecords.get(gradeLevel) ?? []),
  }));

  const byWeekdayRecords = group((r) => schoolDay.get(r.date) as number);
  // An instructional make-up day outside the school week keeps its weekday, so both breakdowns count the same days.
  const weekdays = [...new Set([...schoolWeek, ...schoolDay.values()])].sort((a, b) => a - b);
  const byWeekday = weekdays.map((weekday) => ({
    weekday,
    days: [...schoolDay.values()].filter((w) => w === weekday).length,
    ...weigh(byWeekdayRecords.get(weekday) ?? []),
  }));

  return { from: days[0]?.date ?? '', to: days[days.length - 1]?.date ?? '', byGrade, byWeekday };
}

/**
 * UTC-safe date enumeration. `new Date('YYYY-MM-DD')` parses as UTC midnight;
 * using UTC getters/setters avoids the TZ shift that bites `setDate` on
 * negative-offset hosts (same family as the gregorianToBs C3.7 fix).
 * Returns inclusive [startDate, endDate]. Exported for spec coverage.
 */
export function enumerateDatesUTC(startDate: string, endDate: string): string[] {
  const start = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  if (isNaN(start.getTime()) || isNaN(end.getTime()) || start > end) return [];
  const out: string[] = [];
  for (const d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().split('T')[0]);
  }
  return out;
}

export function midpointDateUTC(startDate: string, endDate: string): string {
  const start = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  const mid = new Date(start.getTime() + (end.getTime() - start.getTime()) / 2);
  return mid.toISOString().split('T')[0];
}

export function dayBeforeUTC(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().split('T')[0];
}

/**
 * ACAD-1.B10 (#1247.4) — school-day records weighed by the school's counting
 * policy: attending categories count 1, partial days their weight (half day
 * 0.5), excused per `excusedTreatment`. `absent` counts records whose status
 * is absent. The rate is attended ÷ recorded, never above 100.
 */
export function weighSchoolDays(
  records: ReadonlyArray<SchoolDayLike>,
  policy: AttendanceCountingPolicy = PLATFORM_ATTENDANCE_COUNTING_POLICY,
  weigh: (status: string, policy: AttendanceCountingPolicy) => number = attendanceRateWeight,
): { attended: number; absent: number; recorded: number; rate: number } {
  let attended = 0;
  let absent = 0;
  for (const r of records) {
    attended += weigh(countedStatus(r), policy);
    if (r.status === 'absent') absent++;
  }
  return { attended, absent, recorded: records.length, rate: attendanceRate(attended, records.length) ?? 0 };
}

/**
 * Per-student attendance rate summary matching `getStudentTrends` and
 * `attendanceBreakdowns` under the school's resolved attendance policy.
 *
 * - Under `daily_presence`: at most 1 mark per student per day (if multiple
 *   records share a date, the best policy weight for that date wins).
 * - Under `per_section_granular` (or default): every record is weighed by the
 *   counting policy (`weighSchoolDays`).
 *
 * Returns `{ studentId, presentDays: 0, recordedDays: 0, rate: null }` when no
 * days were recorded (never a misleading 0% rate).
 */
export function computeStudentAttendanceRate(
  studentId: string,
  records: ReadonlyArray<SchoolDayLike & { date: string }>,
  policy: AttendanceCountingPolicy = PLATFORM_ATTENDANCE_COUNTING_POLICY,
  mode?: AttendancePolicy,
): StudentListAttendanceRateDto {
  if (records.length === 0) {
    return { studentId, presentDays: 0, recordedDays: 0, rate: null };
  }
  if (mode === 'daily_presence') {
    const bestByDate = new Map<string, number>();
    for (const r of records) {
      const weight = attendanceRateWeight(countedStatus(r), policy);
      bestByDate.set(r.date, Math.max(bestByDate.get(r.date) ?? 0, weight));
    }
    let attended = 0;
    for (const w of bestByDate.values()) attended += w;
    const recordedDays = bestByDate.size;
    return {
      studentId,
      presentDays: Math.round(attended * 10) / 10,
      recordedDays,
      rate: attendanceRate(attended, recordedDays),
    };
  }
  const stats = weighSchoolDays(records, policy);
  return {
    studentId,
    presentDays: Math.round(stats.attended * 10) / 10,
    recordedDays: stats.recorded,
    rate: attendanceRate(stats.attended, stats.recorded),
  };
}

export function addDaysUTC(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().split('T')[0];
}

/**
 * Per-student attendance trend: a RECENT window vs a BASELINE window, both
 * anchored on `endDate`. Replaces the prior "first vs second half of the whole
 * window" split, which over a long (e.g. 90-day) window with sparse pilot data
 * collapsed to `stable` for everyone (either half had < 5 records). Comparing
 * the last `recentDays` against the prior `baselineDays` reflects the student's
 * *current* direction and is robust to sparse history.
 *
 * Gates to `stable` when either window has fewer than `minRecords` records
 * (insufficient signal). Thresholds: Δ(recent − baseline) ≥ +5pp → improving,
 * ≤ −5pp → declining, else stable.
 */
export function computeRecentVsBaselineTrend(
  records: ReadonlyArray<SchoolAttendance>,
  endDate: string,
  opts: { recentDays?: number; baselineDays?: number; minRecords?: number } = {},
  policy: AttendanceCountingPolicy = PLATFORM_ATTENDANCE_COUNTING_POLICY,
): 'improving' | 'declining' | 'stable' {
  const recentDays = opts.recentDays ?? 7;
  const baselineDays = opts.baselineDays ?? 30;
  const minRecords = opts.minRecords ?? 3;

  const recentStart = addDaysUTC(endDate, -(recentDays - 1));
  const baselineEnd = addDaysUTC(recentStart, -1);
  const baselineStart = addDaysUTC(endDate, -(baselineDays - 1));

  const recent = records.filter((r) => r.date >= recentStart && r.date <= endDate);
  const baseline = records.filter((r) => r.date >= baselineStart && r.date <= baselineEnd);
  if (recent.length < minRecords || baseline.length < minRecords) return 'stable';

  const recentRate = weighSchoolDays(recent, policy).rate;
  const baselineRate = weighSchoolDays(baseline, policy).rate;
  const delta = recentRate - baselineRate;
  if (delta >= 5) return 'improving';
  if (delta <= -5) return 'declining';
  return 'stable';
}

/**
 * Per-student trend payload for the roster sparkline (Sprint 2). Pure transform
 * over a single student's window records: aggregate rate (attending / records),
 * chronological per-date daily-rate series, direction trend, and totals.
 */
export function computeStudentTrendFromRecords(
  records: ReadonlyArray<SchoolAttendance>,
  endDate: string,
  policy: AttendanceCountingPolicy = PLATFORM_ATTENDANCE_COUNTING_POLICY,
): { rate: number; series: number[]; trend: 'improving' | 'declining' | 'stable'; totalDays: number; absentDays: number } {
  const stats = weighSchoolDays(records, policy);

  const byDate = new Map<string, SchoolAttendance[]>();
  for (const r of records) {
    let arr = byDate.get(r.date);
    if (!arr) { arr = []; byDate.set(r.date, arr); }
    arr.push(r);
  }
  const series = [...byDate.keys()].sort().map((d) => Math.round(weighSchoolDays(byDate.get(d)!, policy).rate));

  return {
    rate: stats.rate,
    series,
    trend: computeRecentVsBaselineTrend(records, endDate, {}, policy),
    totalDays: records.length,
    absentDays: stats.absent,
  };
}

/**
 * Sprint 1 / S1.T5 — structured recording-coverage telemetry.
 *
 * Emits one parseable line per daily summary so a CloudWatch metric filter can
 * track `attendance.coverage = recorded ÷ enrolled`. Low coverage (only a
 * fraction of enrolled students recorded on a day) is the root cause of the
 * misleading ~16% dashboard rate today; making it observable lets us prove the
 * daily roll-call workflow (Sprint 4) closes the gap. `enrolled` is the same
 * denominator the rate uses, so coverage is the share of that denominator that
 * actually has a record.
 */
export function formatAttendanceCoverageMetric(args: {
  schoolId: string;
  date: string;
  recorded: number;
  enrolled: number;
  attendanceRate: number;
}): string {
  const { schoolId, date, recorded, enrolled, attendanceRate } = args;
  const coveragePct = enrolled > 0
    ? Math.round((recorded / enrolled) * 100 * 100) / 100
    : 0;
  return `metric=attendance.coverage schoolId=${schoolId} date=${date} recorded=${recorded} enrolled=${enrolled} coveragePct=${coveragePct} attendanceRatePct=${attendanceRate}`;
}

export interface TermAttendanceBasis {
  startDate: string;
  endDate: string;
  counting: AttendanceCountingPolicy;
  schoolDays: string[] | null;
}

type SectionRows = Awaited<ReturnType<typeof drainStudentSectionAttendance>>;

/**
 * One student's days in a range: the school-day rows, plus the classroom marks
 * of days that have none. late, half day and remote are dates, not a share of
 * the day counts.
 */
function tallyStudentDays(
  records: AttendanceResponseDto[] | SchoolAttendance[], secRows: SectionRows, startDate: string | undefined, endDate: string | undefined,
) {
  const rows: ReadonlyArray<AttendanceResponseDto | SchoolAttendance> = records;
  let present = 0;
  let absent = 0;
  let excused = 0;
  const lateDates = new Set<string>();
  const halfDayDates = new Set<string>();
  const remoteDates = new Set<string>();
  const absentDates = new Set<string>();

  for (const record of rows) {
    switch (record.status as string) {
      case 'present':
        present++;
        break;
      case 'absent':
        absent++;
        absentDates.add(record.date);
        break;
      case 'late':
      case 'tardy':  // Task 1.2: tardy normalizes to late
        lateDates.add(record.date);
        break;
      case 'excused':
        excused++;
        break;
      case 'half_day':
        halfDayDates.add(record.date);
        break;
      case 'remote':  // Task 1.2: remote counts as attending
        remoteDates.add(record.date);
        break;
    }
  }

  let totalDays = rows.length;
  const classroomDays: Array<{ date: string; status: string }> = [];

  // S6 dashboard-truth: union the student's SECTION attendance (post-collapse the
  // daily aggregate is present|excused|absent) so late/half_day reflect the days
  // the student was late/half-day in any section.
  // W1C-2.5 (#1554) — a day with classroom marks and no school-day row counts
  // as a school day, collapsed as the daily_presence derivation does: present
  // when the student attended any classroom, else excused when every miss was
  // excused, else absent.
  const inRange = secRows.filter(r =>
    (!startDate || r.date >= startDate) && (!endDate || r.date <= endDate));
  const sets = granularDateSets(inRange);
  for (const d of sets.late) lateDates.add(d);
  for (const d of sets.halfDay) halfDayDates.add(d);
  for (const d of sets.remote) remoteDates.add(d);
  const countedRows = markHalfDays([...rows], inRange);
  const markedDays = new Set(rows.map(r => r.date));
  const classroomOnly = new Map<string, string[]>();
  for (const r of inRange) {
    if (!markedDays.has(r.date)) classroomOnly.set(r.date, [...(classroomOnly.get(r.date) ?? []), r.status]);
  }
  for (const [date, statuses] of classroomOnly) {
    classroomDays.push({
      date,
      status: isHalfDay(statuses) ? 'half_day' : statuses.some((st) => st !== 'absent' && st !== 'excused') ? 'present' : statuses.includes('excused') && !statuses.includes('absent') ? 'excused' : 'absent',
    });
    totalDays++;
    if (statuses.some(st => st !== 'absent' && st !== 'excused')) {
      if (!isHalfDay(statuses)) present++;
    } else if (statuses.includes('excused') && !statuses.includes('absent')) excused++;
    else {
      absent++;
      absentDates.add(date);
    }
  }

  return { present, absent, excused, lateDates, halfDayDates, absentDates, totalDays, countedRows, classroomDays };
}

@Injectable()
export class AttendanceService {
  private readonly logger = new Logger(AttendanceService.name);
  private readonly overviewCache = new Map<string, OverviewCacheEntry>();
  // Option C: Keyed by "tenantId#studentId" → { name, cachedAt }
  private readonly studentNameCache = new Map<string, StudentNameCacheEntry>();

  private readonly policyCache = new Map<string, { policy: AttendanceCountingPolicy; mode: AttendancePolicy; at: number }>();
  private readonly studentRatesWindowCache = new Map<string, { records: SchoolAttendance[]; cachedAt: number }>();

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: AcademicsEventsService,
    private readonly identityClient: IdentityClientService,
    private readonly dataScopeService: DataScopeService,
    @Optional() private readonly policyResolver?: AttendancePolicyResolverService,
    @Optional() private readonly schoolCalendar?: SchoolCalendarService,
    @Optional() private readonly audit?: AcademicAuditService,
    @Optional() private readonly peopleGroups?: PeopleGroupsService,
  ) {}

  private academicAudit(): AcademicAuditService {
    if (!this.audit) throw new Error('AttendanceService: AcademicAuditService is not provided');
    return this.audit;
  }

  /**
   * Batch-resolve student names using batchGetItems + in-memory TTL cache.
   * Returns a Map<studentId, displayName>. Cache misses are fetched in a
   * single DynamoDB BatchGetItem call (max 100 per chunk, handled by client).
   */
  private async resolveStudentNames(
    client: any,
    tenantId: string,
    studentIds: string[],
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const now = Date.now();
    const uncachedIds: string[] = [];

    // 1. Check cache for each student
    for (const id of studentIds) {
      const cacheKey = `${tenantId}#${id}`;
      const cached = this.studentNameCache.get(cacheKey);
      if (cached && now - cached.cachedAt < STUDENT_NAME_CACHE_TTL_MS) {
        result.set(id, cached.name);
      } else {
        uncachedIds.push(id);
      }
    }

    if (uncachedIds.length === 0) return result;

    // 2. Batch-fetch uncached students
    try {
      const keys = uncachedIds.map(id => ({
        tenantId,
        entityKey: EntityKeyBuilder.student(id),
      }));
      const students = await this.dynamoDBClient.batchGetItems<Student>(client, keys);

      for (const student of students) {
        const name = [student.firstName, student.lastName].filter(Boolean).join(' ');
        if (name) {
          result.set(student.studentId, name);
          this.studentNameCache.set(`${tenantId}#${student.studentId}`, { name, cachedAt: now });
        }
      }
    } catch (error) {
      this.logger.warn(`Batch student name resolution failed: ${error}`);
    }

    return result;
  }

  /**
   * Cross-section presence locks (D4) for a school + date.
   *
   * Returns, for each student who physically attended ANY section that day, a
   * section that recorded them as attending — deduped by lexicographic sectionId
   * order (NOT necessarily the first by period/time; the label is informational).
   * The frontend consults this to lock those students' rows as already-present in
   * subsequent sections under `daily_presence`. Read-only and policy-agnostic: the
   * recording POST never branches on it; the FE decides whether to render locks.
   *
   * Row-level scoped like every sibling read: a section-scoped Teacher only sees
   * locks for students on their own rosters (so they learn a roster student is
   * already present elsewhere, without exposing the whole school's presence);
   * school-scoped roles (Principal/VP/admin) see all.
   */
  async getPresenceLocks(
    schoolId: string,
    date: string,
    context: RequestContext,
  ): Promise<PresenceLockResponseDto> {
    // #1688: the caller's scope first, so a caller with no access to the school reads nothing.
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const NON_ATTENDING = new Set<string>(['absent', 'excused']);

    // Drain every section-attendance row for the school+date (GSI3), bounded so a
    // pathological partition can't loop unbounded (one school+date is far under this).
    const MAX_PAGES = 20;
    const records: SectionAttendance[] = [];
    let startKey: Record<string, any> | undefined;
    let pages = 0;
    do {
      const page = await this.dynamoDBClient.queryGSI<SectionAttendance>(
        client,
        'GSI3',
        GSIKeyBuilder.attendanceDate(context.tenantId, schoolId, date),
        'SEC_ATTEND#',
        'begins_with',
        undefined,
        undefined,
        undefined,
        1000,
        true,
        startKey,
      );
      records.push(...page.items);
      startKey = page.lastEvaluatedKey
        ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString())
        : undefined;
      pages++;
      if (startKey && pages >= MAX_PAGES) {
        this.logger.warn(`getPresenceLocks: hit ${MAX_PAGES}-page cap for school=${schoolId} date=${date}; truncating (locks may be incomplete)`);
        break;
      }
    } while (startKey);

    // First attending record per student wins the lock.
    const firstByStudent = new Map<string, SectionAttendance>();
    for (const r of records) {
      if (NON_ATTENDING.has(r.status)) continue;
      if (!firstByStudent.has(r.studentId)) firstByStudent.set(r.studentId, r);
    }

    const locks = Array.from(firstByStudent.values()).map(r => ({
      studentId: r.studentId,
      lockedBySectionId: r.sectionId,
      lockedBySectionName: r.courseName,
      status: r.status,
    }));

    // Row-level security: a section-scoped Teacher only sees locks for students on
    // their own rosters (mirrors getAttendanceByDate); school-scoped roles see all.
    const scopedLocks = this.dataScopeService.filterByStudentScope(scope, locks);

    this.logger.debug(`getPresenceLocks: school=${schoolId} date=${date} locks=${scopedLocks.length}/${locks.length}`);
    return { schoolId, date, locks: scopedLocks };
  }

  /** #1628 R4B-4: the school days in the school's window with classrooms that have no attendance entered. */
  async attendanceBacklog(
    schoolId: string,
    opts: { teacher?: 'me'; academicYearId?: string },
    context: RequestContext,
  ): Promise<AttendanceBacklogResponseDto> {
    if (!this.schoolCalendar) throw new Error('AttendanceService: SchoolCalendarService is not provided');
    return attendanceBacklog(
      {
        dynamoDBClient: this.dynamoDBClient,
        dataScope: this.dataScopeService,
        identityClient: this.identityClient,
        schoolCalendar: this.schoolCalendar,
        attendanceMode: (id, ctx) => this.resolvedPolicy(id, ctx).then((p) => p.mode).catch((err) => {
          this.logger.warn(`backlog attendance mode unavailable for ${id}: ${(err as Error).message}`);
          return undefined;
        }),
      },
      schoolId,
      opts,
      context,
    );
  }

  /** #2420: which of the classrooms still owe their register on `date`, and whom to remind. */
  async registersToRemind(
    schoolId: string,
    date: string,
    sectionIds: readonly string[],
    scope: DataScope,
    context: RequestContext,
  ): Promise<RegisterReminderTarget[]> {
    if (!this.schoolCalendar) throw new Error('AttendanceService: SchoolCalendarService is not provided');
    return registersToRemind(
      {
        dynamoDBClient: this.dynamoDBClient,
        dataScope: this.dataScopeService,
        identityClient: this.identityClient,
        schoolCalendar: this.schoolCalendar,
        attendanceMode: (id, ctx) => this.resolvedPolicy(id, ctx).then((p) => p.mode).catch((err) => {
          this.logger.warn(`register reminder attendance mode unavailable for ${id}: ${(err as Error).message}`);
          return undefined;
        }),
      },
      schoolId,
      date,
      sectionIds,
      scope,
      context,
    );
  }

  /** #1628 R4B-3: a day's records with status, classroom, paging and guardian-contact options. */
  async listAttendance(query: AttendanceListQueryDto, context: RequestContext): Promise<PaginatedResult<AttendanceListItemDto>> {
    return listAttendance(
      { dynamoDBClient: this.dynamoDBClient, dataScope: this.dataScopeService, identityClient: this.identityClient, peopleGroups: this.peopleGroups },
      query,
      context,
    );
  }

  /**
   * Get attendance for a student over date range.
   * Uses SK range query (BETWEEN) for efficient date-bounded lookups.
   * SK format: SCH_ATTEND#{date}#{studentId}
   * then filter by studentId. This reduces DynamoDB scanned items from O(all_attendance) to O(date_range).
   */
  /**
   * #1891 — whether the caller may read this student's attendance: the
   * caller's scope at `schoolId`, or at the student's own school when no
   * school was given. An unknown student is not readable.
   */
  private async studentReadable(studentId: string, schoolId: string | undefined, context: RequestContext): Promise<DataScope | null> {
    let school = schoolId || undefined;
    if (!school) {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      const student = await this.dynamoDBClient.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
      school = student?.primarySchoolId || undefined;
      if (!school) return null;
    }
    const scope = await this.dataScopeService.resolveScope(context.userId, school, context);
    return (await this.dataScopeService.checkStudentInScope(scope, studentId, context)) ? scope : null;
  }

  async getStudentAttendance(
    studentId: string,
    startDate: string | undefined,
    endDate: string | undefined,
    context: RequestContext,
    schoolId?: string,
  ): Promise<AttendanceResponseDto[]> {
    this.logger.debug(`getStudentAttendance: entry, studentId=${studentId}, startDate=${startDate}, endDate=${endDate}, schoolId=${schoolId || 'not provided'}`);
    // Row-level security, always: without a schoolId the student's own school is the scope (#1891).
    const scope = await this.studentReadable(studentId, schoolId, context);
    if (!scope) {
      return []; // Out of scope — return empty for graceful degradation
    }
    // A parent or student reads the mark and the reason, not staff's notes.
    const toRead = (a: SchoolAttendance) =>
      scope.type === 'student' ? withoutStaffNotes(this.toAttendanceResponse(a)) : this.toAttendanceResponse(a);

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // W1C-2.5 (#1554) — the student's own rows (GSI2), every page, then the
    // range. A tenant-wide range filtered by student read one 365-row page of
    // every student's rows and found almost none of this student's.
    if (startDate && endDate) {
      const rows = await queryEveryPage<SchoolAttendance>(async (startKey, pageSize) => {
        const page = await this.dynamoDBClient.queryGSI<SchoolAttendance>(
          client, 'GSI2', GSIKeyBuilder.attendanceStudent(context.tenantId, studentId), 'SCH_ATTEND#', 'begins_with',
          undefined, undefined, undefined, pageSize, true, startKey,
        );
        return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
      });
      return this.withMarkerNames(rows.filter(a => a.date >= startDate && a.date <= endDate).map(toRead), scope.type, context);
    }

    // Fallback: no date range — query all attendance records for this student
    // This is less efficient but rarely used (only when dates are omitted)
    const result = await this.dynamoDBClient.query<SchoolAttendance>(
      client,
      context.tenantId,
      `SCH_ATTEND#`,
      'studentId = :studentId',
      { ':studentId': studentId },
      undefined,
      365,
    );

    return this.withMarkerNames(result.items.map(toRead), scope.type, context);
  }

  /** Names who last set each mark other than present, for staff only. A name that cannot be read is left out. */
  private async withMarkerNames(rows: AttendanceResponseDto[], scopeType: string, context: RequestContext): Promise<AttendanceResponseDto[]> {
    if (scopeType === 'student' || !(await academicFlagOn('acadAttendanceMarkerName', context.tenantId))) return rows;
    const marker = (r: AttendanceResponseDto) => (r.status === 'present' ? undefined : r.updatedBy ?? r.createdBy);
    const ids = [...new Set(rows.map(marker).filter((id): id is string => !!id))];
    const names = new Map(await Promise.all(ids.map(async (id) => [id, await this.identityClient.getUserDisplayName(id, context)] as const)));
    return rows.map((r) => {
      const markedByName = names.get(marker(r) ?? '');
      return markedByName ? { ...r, markedByName } : r;
    });
  }

  /**
   * Get daily attendance summary for a school
   *
   * Task 1.1: Uses enrollment count for totalStudents denominator
   * Task 1.2: Handles tardy (→ late) and remote statuses
   * Task 1.6: Computes byGradeLevel from enrollment data
   */
  async getDailyAttendanceSummary(
    schoolId: string,
    date: string,
    context: RequestContext,
    academicYearId?: string,
    /** Ticket 11: Pre-fetched enrollments to avoid redundant queries in trend loops */
    cachedEnrollments?: Enrollment[],
    /**
     * S6 dashboard-truth: when true, source the granular late/half_day/remote
     * overlay counts from the SECTION layer (one extra bounded SEC_ATTEND read).
     * OFF by default so the per-date trend loop pays nothing — it only needs the
     * rate, not the breakdown.
     */
    includeSectionGranular = false,
    readDay?: DayReader,
  ): Promise<DailyAttendanceSummaryDto> {
    this.logger.debug(`getDailyAttendanceSummary: entry, schoolId=${schoolId}, date=${date}, academicYearId=${academicYearId || 'none'}, hasCachedEnrollments=${!!cachedEnrollments}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Query attendance records for this school+date
    // #1665 — every page: a school with over 1,000 records on one date must
    // not lose the later ones.
    const result = {
      items: await (readDay ? readDay(date) : this.schoolDayRows(client, context.tenantId, schoolId, date)),
    };

    // Row-level security: filter attendance records by user's data scope
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    // #1796: a status outside the enum is an anomaly, never counted as present or absent.
    const inScope = filterByWorkScope(this.dataScopeService, scope, result.items, context.userId);
    const scopedAttendance = inScope.filter((a) => KNOWN_ATTENDANCE_STATUSES.has(a.status));
    const unknownStatusRecords = inScope.length - scopedAttendance.length;

    // #1789: the same date gives the same figures with or without the year.
    if (!academicYearId && !cachedEnrollments?.length) academicYearId = await this.yearForDate(schoolId, date, context);

    // Task 1.1: Query enrollment records to get actual student count
    // Ticket 11: Use pre-fetched enrollments if provided (avoids N redundant queries in trend)
    let enrolledStudents: Enrollment[] = cachedEnrollments || [];
    if (enrolledStudents.length === 0 && academicYearId) {
      try {
        const enrollmentResult = {
          items: await this.everyGSIPage<Enrollment>(
            client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `ENROLLMENT#${academicYearId}`,
            'entityType = :entityType', { ':entityType': 'ENROLLMENT' },
          ),
        };
        enrolledStudents = enrollmentResult.items;
      } catch (error) {
        this.logger.warn(`Failed to fetch enrollments for totalStudents: ${error}`);
      }
    }
    // #1724: the students enrolled on this date, not today's statuses; #1670: never a test record.
    enrolledStudents = enrolledStudents.filter(e => !e.isTestRecord && enrollmentCoversDate(e, date));

    // Apply scope to enrollments too (Teacher only sees their students)
    enrolledStudents = this.dataScopeService.filterByStudentScope(scope, enrolledStudents);

    // Task 1.1: totalStudents = enrollment count (falls back to record count if no enrollment data)
    const totalStudents = enrolledStudents.length > 0
      ? enrolledStudents.length
      : scopedAttendance.length;

    const summary: DailyAttendanceSummaryDto & { totalRecorded: number; remote: number } = {
      schoolId,
      date,
      totalStudents,
      totalRecorded: scopedAttendance.length,
      present: 0,
      absent: 0,
      late: 0,
      excused: 0,
      halfDay: 0,
      remote: 0,
      attendanceRate: null,
      ...(unknownStatusRecords > 0 && { unknownStatusRecords }),
    };

    // Task 1.6: Build grade-level map from enrollment data
    const studentGradeMap = new Map<string, string>();
    if (enrolledStudents.length > 0) {
      for (const enrollment of enrolledStudents) {
        studentGradeMap.set(enrollment.studentId, enrollment.gradeLevel || 'Unclassified');
      }
    }

    // Grade-level aggregation
    const gradeLevelAgg = new Map<string, { total: number; present: number; absent: number }>();

    // S4.T5: rate numerator is policy-weighted (half_day=0.5, excused per the
    // policy's excusedTreatment) via the single shared `attendanceRateWeight`
    // helper, rather than counting every "attending" bucket as a whole day.
    const countingPolicy = await this.countingPolicy(schoolId, context);
    let attendingWeight = 0;

    // Granular overlays as distinct-student sets — direct SCH_ATTEND statuses
    // here, section rows unioned below when includeSectionGranular. present/
    // absent/excused stay exclusive counts; late/halfDay/remote are informational
    // overlays (a late student is also counted present), so they never feed the rate.
    const lateStudents = new Set<string>();
    const halfDayStudents = new Set<string>();
    const remoteStudents = new Set<string>();

    for (const attendance of scopedAttendance) {
      attendingWeight += attendanceRateWeight(countedStatus(attendance), countingPolicy);

      // present/absent/excused are the exclusive daily partition (one SCH_ATTEND
      // row per student). late/half_day/remote are informational overlays kept as
      // distinct-student sets: DIRECT rows here (legacy/@Post), section rows
      // unioned after the loop when includeSectionGranular. (Section-derived
      // SCH_ATTEND collapses to present|excused|absent, so for section-driven
      // schools the overlays come entirely from the section union below.)
      switch (attendance.status) {
        case 'present':
          summary.present++;
          break;
        case 'absent':
          summary.absent++;
          break;
        case 'late':
        case 'tardy':  // Task 1.2: tardy normalizes to late
          lateStudents.add(attendance.studentId);
          break;
        case 'excused':
          summary.excused++;
          break;
        case 'half_day':
          halfDayStudents.add(attendance.studentId);
          break;
        case 'remote':  // Task 1.2: remote counts as attending
          remoteStudents.add(attendance.studentId);
          break;
      }

      // Task 1.6: Aggregate by grade level
      if (studentGradeMap.size > 0) {
        const grade = studentGradeMap.get(attendance.studentId) || 'Unclassified';
        let gradeData = gradeLevelAgg.get(grade);
        if (!gradeData) {
          gradeData = { total: 0, present: 0, absent: 0 };
          gradeLevelAgg.set(grade, gradeData);
        }
        gradeData.total++;
        if (attendance.status === 'present' || attendance.status === 'late' ||
            attendance.status === 'tardy' || attendance.status === 'half_day' ||
            attendance.status === 'remote') {
          gradeData.present++;
        } else if (attendance.status === 'absent') {
          gradeData.absent++;
        }
      }
    }

    // S6 dashboard-truth: union the SECTION layer's granular statuses into the
    // overlays (authoritative post-collapse). One bounded SEC_ATTEND read, only
    // when requested; degrades to direct-only on failure so the summary never 500s.
    if (includeSectionGranular) {
      try {
        const secRows = await drainSectionAttendanceForDate(this.dynamoDBClient, client, context.tenantId, schoolId, date, this.logger);
        const scopedSec = filterByWorkScope(this.dataScopeService, scope, secRows, context.userId);
        const sets = granularStudentSets(scopedSec);
        for (const id of sets.late) lateStudents.add(id);
        for (const id of sets.halfDay) halfDayStudents.add(id);
        for (const id of sets.remote) remoteStudents.add(id);
      } catch (err) {
        this.logger.warn(`getDailyAttendanceSummary: section-granular overlay read failed for ${schoolId} ${date}; using direct-only: ${(err as Error).message}`);
      }
    }
    summary.late = lateStudents.size;
    summary.halfDay = halfDayStudents.size;
    summary.remote = remoteStudents.size;

    this.logger.debug(`getDailyAttendanceSummary: totalStudents=${totalStudents}, totalRecorded=${scopedAttendance.length}, enrolledCount=${enrolledStudents.length}`);
    // #1789/#1797: one meaning for the day's rate — policy-weighted attended ÷
    // students marked; null when nobody is marked. How much of the school was
    // marked is coverage (recorded ÷ enrolled), null without enrolment, so a
    // half-taken morning reads as low coverage rather than low attendance.
    summary.attendanceRate = percent2(attendingWeight, scopedAttendance.length);
    summary.markedRate = summary.attendanceRate === null ? null : Math.round(summary.attendanceRate * 10) / 10;
    summary.coveragePct = enrolledStudents.length > 0 ? percent2(scopedAttendance.length, enrolledStudents.length) ?? undefined : undefined;

    // #1674: the shared metrics over the day's members only (no fallback denominator).
    if (enrolledStudents.length > 0) {
      const byStudent = new Map<string, Array<{ date: string; status: string }>>();
      for (const r of scopedAttendance) byStudent.set(r.studentId, [...(byStudent.get(r.studentId) ?? []), { date, status: countedStatus(r) }]);
      const day = sumAttendanceMetrics([...new Set(enrolledStudents.map((e) => e.studentId))]
        .map((id) => studentAttendanceMetrics([date], byStudent.get(id) ?? [], countingPolicy)));
      Object.assign(summary, {
        expectedStudents: day.expectedDays,
        recordedStudents: day.recordedDays,
        attendedWeight: day.attendedDays,
        expectedRate: day.expectedRate,
        dayState: day.recordedDays > 0 ? 'recorded' : 'unmarked',
      });
    }

    // S1.T5: structured coverage telemetry (recorded ÷ enrolled) so a metric
    // filter can surface recording sparsity — the root cause of the low rate.
    this.logger.log(formatAttendanceCoverageMetric({
      schoolId,
      date,
      recorded: scopedAttendance.length,
      enrolled: totalStudents,
      attendanceRate: summary.attendanceRate ?? 0,
    }));

    // Task 1.6: Convert grade aggregation to DTO format
    if (gradeLevelAgg.size > 0) {
      const byGradeLevel: Record<string, { total: number; present: number; absent: number; rate: number; recordedCount: number }> = {};
      // Also include grades from enrollment that may have no attendance records yet
      for (const enrollment of enrolledStudents) {
        const grade = enrollment.gradeLevel || 'Unclassified';
        if (!gradeLevelAgg.has(grade)) {
          gradeLevelAgg.set(grade, { total: 0, present: 0, absent: 0 });
        }
      }
      for (const [grade, data] of gradeLevelAgg) {
        // Get enrolled count for this grade
        const enrolledInGrade = enrolledStudents.filter(
          e => (e.gradeLevel || 'Unclassified') === grade
        ).length;
        const gradeTotal = enrolledInGrade > 0 ? enrolledInGrade : data.total;
        byGradeLevel[grade] = {
          total: gradeTotal,
          present: data.present,
          absent: data.absent,
          rate: gradeTotal > 0 ? Math.round((data.present / gradeTotal) * 100 * 100) / 100 : 0,
          recordedCount: data.total,
        };
      }
      summary.byGradeLevel = byGradeLevel;
    }

    return summary;
  }

  /**
   * Get student attendance summary
   * Task 1.2: Handles tardy and remote statuses
   */
  async getStudentAttendanceSummary(
    studentId: string,
    schoolId: string,
    academicYearId: string,
    startDate: string | undefined,
    endDate: string | undefined,
    context: RequestContext,
    studentName: string = ''
  ): Promise<StudentAttendanceSummaryDto> {
    this.logger.debug(`getStudentAttendanceSummary: entry, studentId=${studentId}, schoolId=${schoolId}, academicYearId=${academicYearId}`);
    // Row-level security, always: without a schoolId the student's own school is the scope (#1891).
    if (!(await this.studentReadable(studentId, schoolId, context))) {
      // Return empty summary for out-of-scope students (graceful degradation)
      return {
        studentId, studentName, schoolId, academicYearId,
        totalDays: 0, present: 0, absent: 0, late: 0, excused: 0, halfDay: 0,
        attendanceRate: null, dateRange: { start: startDate ?? '', end: endDate ?? '' },
      };
    }

    const attendanceRecords = await this.getStudentAttendance(
      studentId,
      startDate,
      endDate,
      context,
      schoolId || undefined,
    );
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    let secRows: SectionRows | null = null;
    try {
      secRows = await drainStudentSectionAttendance(this.dynamoDBClient, client, context.tenantId, studentId, this.logger);
    } catch (err) {
      this.logger.warn(`getStudentAttendanceSummary: section overlay read failed for student=${studentId}; using direct-only: ${(err as Error).message}`);
    }
    const { present, absent, excused, lateDates, halfDayDates, absentDates, totalDays, countedRows, classroomDays } =
      tallyStudentDays(attendanceRecords, secRows ?? [], startDate, endDate);

    const counting = await this.countingPolicy(schoolId, context);
    const countedDays = [...countedRows.map((r) => ({ date: r.date, status: countedStatus(r) })), ...classroomDays];

    // #1673: the same days against the school days the student was expected at school.
    const expectedFields = await this.studentExpectedFields(
      client, studentId, schoolId, academicYearId, startDate, endDate, counting, countedDays, context,
    );

    // Overlays never feed the rate; a range with no marked day has no rate.
    const attendanceRate = totalDays > 0
      ? Math.round((weighSchoolDays(countedDays, counting).attended / totalDays) * 100 * 100) / 100
      : null;

    return {
      studentId,
      studentName,
      schoolId,
      academicYearId,
      totalDays,
      present,
      absent,
      late: lateDates.size,
      excused,
      halfDay: halfDayDates.size,
      attendanceRate,
      absentDates: [...absentDates].sort(),
      ...expectedFields,
      dateRange: { start: startDate ?? '', end: endDate ?? '' },
    };
  }

  /**
   * What counting a term needs from identity, read with the operator's token:
   * the term's days up to `asOf` (now, or a scheduled publish's time), the
   * school days in them and the counting policy. Null when there is no such
   * term or it hasn't started.
   */
  async termBasis(
    schoolId: string, academicYearId: string, termId: string, context: RequestContext, asOf?: Date,
  ): Promise<TermAttendanceBasis | null> {
    const periods = await this.identityClient.getGradingPeriods(schoolId, academicYearId, context);
    const term = periods.find((p) => p.termId === termId);
    if (!term?.startDate) return null;
    const through = localIsoDate(await this.identityClient.getTenantTimezone(context), asOf);
    const startDate = term.startDate.slice(0, 10);
    const lastDay = term.endDate ? term.endDate.slice(0, 10) : through;
    const endDate = lastDay < through ? lastDay : through;
    if (endDate < startDate) return null;
    const counting = await this.countingPolicy(schoolId, context);
    const schoolDays = await this.instructionalDates(schoolId, academicYearId, startDate, endDate, context);
    return { startDate, endDate, counting, schoolDays };
  }

  /**
   * A term's attendance per student, for the copy kept on a published result
   * card: the profile summary's counts. Reads the academics table only, so the
   * scheduled publish can run it. The caller has already been allowed to
   * publish for the school. A student whose rows can't all be read, or who has
   * no marked day, is left out rather than given a partial count.
   */
  async termAttendance(
    basis: TermAttendanceBasis, schoolId: string, academicYearId: string, studentIds: string[],
    context: RequestContext, client: DynamoDBDocumentClient,
  ): Promise<Map<string, ResultCardAttendanceDto>> {
    const out = new Map<string, ResultCardAttendanceDto>();
    const { startDate, endDate, counting, schoolDays } = basis;
    const members = schoolDays
      ? await this.yearMembers(client, schoolId, academicYearId, context, { wholeSchool: true }).catch(() => undefined)
      : undefined;

    for (let i = 0; i < studentIds.length; i += 10) {
      await Promise.all(studentIds.slice(i, i + 10).map(async (studentId) => {
        try {
          const [rows, secRows] = await Promise.all([
            queryEveryPage<SchoolAttendance>(async (startKey, pageSize) => {
              const page = await this.dynamoDBClient.queryGSI<SchoolAttendance>(
                client, 'GSI2', GSIKeyBuilder.attendanceStudent(context.tenantId, studentId), 'SCH_ATTEND#', 'begins_with',
                undefined, undefined, undefined, pageSize, true, startKey,
              );
              return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
            }),
            drainStudentSectionAttendance(this.dynamoDBClient, client, context.tenantId, studentId, this.logger),
          ]);
          const t = tallyStudentDays(
            rows.filter((r) => r.schoolId === schoolId && r.date >= startDate && r.date <= endDate),
            secRows.filter((r) => r.schoolId === schoolId), startDate, endDate,
          );
          if (t.totalDays === 0) return;
          const days = [...t.countedRows.map((r) => ({ date: r.date, status: countedStatus(r) })), ...t.classroomDays];
          const member = members?.get(studentId);
          out.set(studentId, {
            startDate,
            endDate,
            ...(schoolDays && member && { expectedDays: studentAttendanceMetrics(expectedDatesFor(schoolDays, member.spans), days, counting).expectedDays }),
            totalDays: t.totalDays,
            present: t.present,
            absent: t.absent,
            late: t.lateDates.size,
            excused: t.excused,
            halfDay: t.halfDayDates.size,
            attendanceRate: Math.round((weighSchoolDays(days, counting).attended / t.totalDays) * 100 * 100) / 100,
          });
        } catch (err) {
          this.logger.warn(`termAttendance: left out student=${studentId}: ${(err as Error).message}`);
        }
      }));
    }
    return out;
  }

  private async studentExpectedFields(
    client: DynamoDBDocumentClient, studentId: string, schoolId: string, academicYearId: string | undefined,
    startDate: string | undefined, endDate: string | undefined, policy: AttendanceCountingPolicy,
    days: ReadonlyArray<{ date: string; status: string }>, context: RequestContext,
  ): Promise<Pick<StudentAttendanceSummaryDto, 'expectedDays' | 'recordedDays' | 'expectedRate' | 'markedRate' | 'coveragePct'>> {
    try {
      const timeZone = await Promise.resolve(this.identityClient?.getTenantTimezone?.(context)).catch(() => null) ?? null;
      const to = endDate || localIsoDate(timeZone);
      let from = startDate;
      let yearId = academicYearId || undefined;
      if (!from || !yearId) {
        const years = await this.identityClient.getAcademicYears(schoolId, context);
        const year = years.find((y) => y.yearId === yearId)
          ?? years.find((y) => y.startDate && y.endDate && y.startDate.slice(0, 10) <= to && to <= y.endDate.slice(0, 10))
          ?? years.find((y) => y.isCurrent);
        yearId = yearId ?? year?.yearId;
        from = from ?? year?.startDate?.slice(0, 10);
      }
      if (!from || !yearId) return {};
      const basis = await this.expectedBasis(client, schoolId, yearId, from, to, context);
      const member = basis?.members.get(studentId);
      if (!basis || !member) return {};
      const m = studentAttendanceMetrics(expectedDatesFor(basis.dates, member.spans), days, policy);
      return { expectedDays: m.expectedDays, recordedDays: m.recordedDays, expectedRate: m.expectedRate, markedRate: m.markedRate, coveragePct: m.coveragePct };
    } catch (err) {
      this.logger.warn(`getStudentAttendanceSummary: expected days unavailable for student=${studentId}: ${(err as Error).message}`);
      return {};
    }
  }

  // ============================================
  // Attendance Trend & Alerts
  // ============================================

  /**
   * GET /academics/attendance/trend (validation F-01): the rate is over the
   * year's enrolled students, as the overview's is. Without an
   * academicYearId the school's current year is used; when none can be read
   * the rate falls back to recorded students, as before.
   */
  async getSchoolAttendanceTrend(
    schoolId: string,
    startDate: string,
    endDate: string,
    context: RequestContext,
    academicYearId?: string,
  ): Promise<DailyAttendanceSummaryDto[]> {
    const yearId = academicYearId
      ?? (await this.identityClient.getCurrentAcademicYear(schoolId, context).catch(() => null))?.yearId;
    return this.getAttendanceTrend(schoolId, startDate, endDate, context, yearId, { schoolDays: true });
  }

  /**
   * Get attendance trend (daily summaries) over a date range
   * Task 1.7: Parallelized with bounded concurrency (batches of 10)
   *
   * #1674 `schoolDays`: every instructional day of the school calendar is an
   * entry — `dayState: 'unmarked'` when nobody was recorded, `'unavailable'`
   * (rates null) when its read failed — and a no-school day appears only when
   * it has records. Without it, or when the calendar cannot be read, only
   * days with records are returned, as before.
   */
  async getAttendanceTrend(
    schoolId: string,
    startDate: string,
    endDate: string,
    context: RequestContext,
    academicYearId?: string,
    opts: { schoolDays?: boolean } = {},
  ): Promise<DailyAttendanceSummaryDto[]> {
    this.logger.debug(`getAttendanceTrend: entry, schoolId=${schoolId}, startDate=${startDate}, endDate=${endDate}, academicYearId=${academicYearId || 'none'}`);
    const dates = enumerateDatesUTC(startDate, endDate);
    if (dates.length > MAX_TREND_DAYS) {
      throw new BadRequestException({
        code: 'INVALID_DATE_RANGE',
        message: `Date range must not exceed ${MAX_TREND_DAYS} days`,
        meta: { startDate, endDate, maxDays: MAX_TREND_DAYS },
      });
    }

    let instructional: Set<string> | undefined;
    if (opts.schoolDays && this.schoolCalendar && dates.length) {
      try {
        const cal = await this.schoolCalendar.range(schoolId, { academicYearId, from: dates[0], to: dates[dates.length - 1] }, context);
        instructional = new Set(cal.days.filter((d) => d.isInstructionalDay).map((d) => d.date));
      } catch (err) {
        this.logger.warn(`getAttendanceTrend: calendar unavailable for ${schoolId}; recorded days only: ${(err as Error).message}`);
      }
    }

    // A year's enrolments are read once for the whole trend. Without an
    // academicYearId each date belongs to the year that holds it.
    const byYear = new Map<string, Promise<Enrollment[] | undefined>>();
    const enrollmentsOf = (yearId: string | undefined): Promise<Enrollment[] | undefined> => {
      if (!yearId) return Promise.resolve(undefined);
      let found = byYear.get(yearId);
      if (!found) {
        found = this.dynamoDBClient.getClient(context.tenantId, context.jwtToken)
          .then((client) => this.everyGSIPage<Enrollment>(
            client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `ENROLLMENT#${yearId}`,
            'entityType = :entityType', { ':entityType': 'ENROLLMENT' },
          ))
          .catch((error) => {
            this.logger.warn(`Failed to pre-fetch enrollments for trend: ${error}`);
            return undefined;
          });
        byYear.set(yearId, found);
      }
      return found;
    };

    const readDay = await this.openDays(
      await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken), context, schoolId, dates,
    );

    // Task 1.7: Process in parallel batches of 10
    const summaries: DailyAttendanceSummaryDto[] = [];
    const BATCH_SIZE = 10;

    for (let i = 0; i < dates.length; i += BATCH_SIZE) {
      const batch = dates.slice(i, i + BATCH_SIZE);
      const batchResults = await Promise.all(
        batch.map(async (dateStr): Promise<DailyAttendanceSummaryDto | null> => {
          const schoolDay = instructional?.has(dateStr);
          try {
            const summary = await this.getDailyAttendanceSummary(
              schoolId, dateStr, context, academicYearId,
              await enrollmentsOf(academicYearId ?? (await this.yearForDate(schoolId, dateStr, context))), false, readDay,
            );
            const recorded = ((summary as { totalRecorded?: number }).totalRecorded ?? 0) > 0;
            // #1790: records on a day the calendar says is not a school day are an anomaly, not a school day.
            if (recorded) return { ...summary, dayState: 'recorded', ...(instructional && !schoolDay && { offDay: true }) };
            return schoolDay ? { ...summary, dayState: 'unmarked' } : null;
          } catch (error) {
            this.logger.warn(`Failed to get attendance summary for ${dateStr}: ${error}`);
            return schoolDay ? unavailableDay(schoolId, dateStr) : null;
          }
        })
      );
      for (const result of batchResults) {
        if (result) summaries.push(result);
      }
    }

    this.logger.debug(`getAttendanceTrend: completed, ${summaries.length} daily summaries returned`);
    return summaries;
  }

  /** The school's academic year holding `date`, else its current year; undefined when neither can be read. */
  private async yearForDate(schoolId: string, date: string, context: RequestContext): Promise<string | undefined> {
    try {
      const years = await this.identityClient.getAcademicYears(schoolId, context);
      const holding = years.find((y) => y.startDate && y.endDate && y.startDate.slice(0, 10) <= date && date <= y.endDate.slice(0, 10));
      return (holding ?? years.find((y) => y.isCurrent))?.yearId;
    } catch (err) {
      this.logger.warn(`academic year for ${schoolId} ${date} unavailable: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * #1673 — who was expected at school and on which dates, for per-student
   * rates: the year's members with their spans, and the instructional dates of
   * [from, to] through the school's today. Null when the year, the enrollments
   * or the calendar cannot be read; callers then keep their recorded-day rate.
   */
  private async expectedBasis(
    client: DynamoDBDocumentClient, schoolId: string, academicYearId: string | undefined, from: string, to: string, context: RequestContext,
  ): Promise<{ members: Map<string, { gradeLevel: string; spans: MembershipSpan[] }>; dates: string[] } | null> {
    try {
      const yearId = academicYearId || (await this.yearForDate(schoolId, to, context));
      if (!yearId) return null;
      const dates = await this.instructionalDatesThroughToday(schoolId, yearId, from, to, context);
      if (!dates) return null;
      const members = await this.yearMembers(client, schoolId, yearId, context);
      return members.size === 0 ? null : { members, dates };
    } catch (err) {
      this.logger.warn(`expected days unavailable for ${schoolId} ${from}..${to}: ${(err as Error).message}`);
      return null;
    }
  }

  /** The school's counting policy (archetype default until schools can override it). */
  private async countingPolicy(schoolId: string, context: RequestContext): Promise<AttendanceCountingPolicy> {
    return (await this.resolvedPolicy(schoolId, context)).policy;
  }

  /** The school's counting policy and attendance mode; no mode without a resolver. */
  private async resolvedPolicy(schoolId: string, context: RequestContext): Promise<{ policy: AttendanceCountingPolicy; mode?: AttendancePolicy }> {
    if (!this.policyResolver) return { policy: PLATFORM_ATTENDANCE_COUNTING_POLICY };
    // The trend loop asks once per day; resolve once per school per minute.
    const key = `${context.tenantId}:${schoolId}`;
    const hit = this.policyCache.get(key);
    if (hit && Date.now() - hit.at < POLICY_CACHE_TTL_MS) return hit;
    const { countingPolicy, effectiveMode } = await this.policyResolver.resolveEffectivePolicy(schoolId, context);
    if (this.policyCache.size >= 500) this.policyCache.clear();
    this.policyCache.set(key, { policy: countingPolicy, mode: effectiveMode, at: Date.now() });
    return { policy: countingPolicy, mode: effectiveMode };
  }

  /**
   * #1792 — the year's members in the caller's scope on the monthly return's
   * rule (span-aware: a withdrawn student belongs up to their exit date), with
   * each student's grade and spans.
   */
  private async yearMembers(
    client: DynamoDBDocumentClient, schoolId: string, academicYearId: string, context: RequestContext, opts: { wholeSchool?: boolean } = {},
  ) {
    const members = new Map<string, { gradeLevel: string; spans: MembershipSpan[] }>();
    if (!academicYearId) return members;
    const enrollments = await queryEveryPage<Enrollment>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<Enrollment>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `ENROLLMENT#${academicYearId}#`, 'begins_with',
        undefined, undefined, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    const scoped = opts.wholeSchool
      ? enrollments
      : this.dataScopeService.filterByStudentScope(await this.dataScopeService.resolveScope(context.userId, schoolId, context), enrollments);
    for (const m of resolveAttendanceMembership(scoped as unknown as Parameters<typeof resolveAttendanceMembership>[0]).students.values()) {
      members.set(m.studentId, { gradeLevel: m.gradeLevel || 'Unclassified', spans: m.spans });
    }
    return members;
  }

  /**
   * #1792 — instructional dates of [from, to], through the school's today;
   * null when the school calendar cannot be read.
   */
  private async instructionalDatesThroughToday(
    schoolId: string, academicYearId: string, from: string, to: string, context: RequestContext,
  ): Promise<string[] | null> {
    if (!this.schoolCalendar || !academicYearId) return null;
    const timeZone = await Promise.resolve(this.identityClient?.getTenantTimezone?.(context)).catch(() => null) ?? null;
    const today = localIsoDate(timeZone);
    return this.instructionalDates(schoolId, academicYearId, from, to < today ? to : today, context);
  }

  private async instructionalDates(
    schoolId: string, academicYearId: string, from: string, to: string, context: RequestContext,
  ): Promise<string[] | null> {
    if (!this.schoolCalendar || !academicYearId) return null;
    try {
      if (to < from) return [];
      const calendar = await this.schoolCalendar.range(schoolId, { academicYearId, from, to }, context);
      return calendar.days.filter((d) => d.isInstructionalDay).map((d) => d.date);
    } catch (err) {
      this.logger.warn(`school days unavailable for ${schoolId} ${from}..${to}: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * Who is out today and who is back (#1611): `absent` holds students whose
   * school-day record today is absent or excused; `back` those attending today
   * whose latest earlier record, within the last 7 days, was absent or excused.
   * With no record yet today both sets are empty and `recorded` is false.
   */
  async studentStatusToday(
    schoolId: string,
    context: RequestContext,
    now?: Date,
  ): Promise<{ date: string; recorded: boolean; partial: boolean; absent: Set<string>; back: Set<string> }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const timeZone = await this.identityClient?.getTenantTimezone?.(context).catch(() => null) ?? null;
    const today = localIsoDate(timeZone, now);
    const dates = [today];
    for (let i = 1; i <= 7; i++) {
      dates.push(new Date(Date.parse(`${today}T00:00:00Z`) - i * 86_400_000).toISOString().slice(0, 10));
    }
    const { byStudent, partial } = await this.schoolDayRecords(client, schoolId, dates, { has: () => true }, context);
    const out = (status: string) => status === 'absent' || status === 'excused';
    const absent = new Set<string>();
    const back = new Set<string>();
    let recorded = false;
    for (const [studentId, records] of byStudent) {
      const todays = records.find((r) => r.date === today);
      if (!todays) continue;
      recorded = true;
      if (out(todays.status)) {
        absent.add(studentId);
        continue;
      }
      const earlier = records.filter((r) => r.date < today).sort((a, b) => b.date.localeCompare(a.date))[0];
      if (earlier && out(earlier.status)) back.add(studentId);
    }
    return { date: today, recorded, partial, absent, back };
  }

  /**
   * #2499 — what the watch list needs to know about a school today: who is
   * enrolled, and whom each attendance line matches. The whole school, whatever
   * the caller's class scope: the caller is authorized by the watch list itself.
   * Attendance is read only when a line is set.
   */
  async watchListBasis(schoolId: string, rules: WatchListRules, context: RequestContext) {
    const timeZone = await Promise.resolve(this.identityClient?.getTenantTimezone?.(context)).catch(() => null) ?? null;
    const today = localIsoDate(timeZone);
    const unavailable = () => new ServiceUnavailableException({
      code: 'WATCH_LIST_CALENDAR_UNAVAILABLE', message: 'The school year or calendar could not be read',
    });
    const years = await this.identityClient.getAcademicYears(schoolId, context).catch(() => { throw unavailable(); });
    const year = years.find((y) => y.startDate && y.endDate && y.startDate.slice(0, 10) <= today && today <= y.endDate.slice(0, 10))
      ?? years.find((y) => y.isCurrent);
    if (!year) throw unavailable();
    const yearId = year.yearId;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const members = await this.yearMembers(client, schoolId, yearId, context, { wholeSchool: true });
    for (const [studentId, member] of members) {
      if (expectedDatesFor([today], member.spans).length === 0) members.delete(studentId);
    }

    const attendanceBelow = new Map<string, number>();
    const absentDays = new Map<string, number>();
    let partial = false;
    const wantsRate = rules.attendanceBelowPct !== undefined;
    const wantsDays = rules.absentDaysThisMonth !== undefined;
    if (members.size && (wantsRate || wantsDays)) {
      const from = year.startDate?.slice(0, 10);
      const schoolDays = from ? await this.instructionalDatesThroughToday(schoolId, yearId, from, today, context) : null;
      if (!schoolDays) throw unavailable();
      const system = wantsDays && this.schoolCalendar ? await this.schoolCalendar.calendarSystem(context.tenantId) : 'gregorian';
      const month = calendarMonthOf(today, system);
      const monthDays = schoolDays.filter((d) => calendarMonthOf(d, system) === month);
      const read = wantsRate ? schoolDays : monthDays;
      const records = await this.schoolDayRecords(client, schoolId, read, members, context);
      partial = records.partial;
      const policy = await this.countingPolicy(schoolId, context);
      const inMonth = new Set(monthDays);
      for (const [studentId, member] of members) {
        const own = records.byStudent.get(studentId) ?? [];
        if (wantsRate) {
          const m = measureAbsence(expectedDatesFor(schoolDays, member.spans), own, policy);
          if (m.recordedDays >= MIN_RECORDED_SCHOOL_DAYS && m.markedRate !== null && m.markedRate < rules.attendanceBelowPct!) {
            attendanceBelow.set(studentId, m.markedRate);
          }
        }
        if (wantsDays) {
          const expected = new Set(expectedDatesFor(monthDays, member.spans));
          const absent = new Set(own.filter((r) => r.status === 'absent' && inMonth.has(r.date) && expected.has(r.date)).map((r) => r.date)).size;
          if (absent >= rules.absentDaysThisMonth!) absentDays.set(studentId, absent);
        }
      }
    }
    return {
      date: today, academicYearId: yearId, members, attendanceBelow, absentDays, partial,
      namesOf: (studentIds: string[]) => this.resolveStudentNames(client, context.tenantId, studentIds),
    };
  }

  /**
   * #2393 — the counselor's follow-ups: students with an absence over the
   * last school days that nothing explains. Counselor and Principal only.
   * Off (404) until `acadCounselorFollowUps` is on.
   */
  async getFollowUps(
    schoolId: string,
    days: number | undefined,
    page: { limit: number; offset: number },
    context: RequestContext,
  ): Promise<FollowUpsResponse> {
    if (!(await academicFlagOn('acadCounselorFollowUps', context.tenantId))) {
      throw new NotFoundException({ code: 'FOLLOW_UPS_DISABLED', message: 'Follow-ups are not turned on for this school', meta: { flag: 'acadCounselorFollowUps' } });
    }
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    if (!FOLLOW_UP_ROLES.has(scope.role ?? '')) {
      throw new ForbiddenException({ code: 'FOLLOW_UPS_NOT_ALLOWED', message: 'Follow-ups are for the counselor and the principal' });
    }
    const window = Math.min(Math.max(Math.trunc(days ?? FOLLOW_UP_DAYS_DEFAULT) || FOLLOW_UP_DAYS_DEFAULT, 1), FOLLOW_UP_DAYS_MAX);
    const timeZone = await Promise.resolve(this.identityClient?.getTenantTimezone?.(context)).catch(() => null) ?? null;
    const today = localIsoDate(timeZone);
    // Wide enough that a long holiday still leaves `window` school days to find.
    const from = addDaysUTC(today, -(FOLLOW_UP_DAYS_MAX * 7));
    const yearId = await this.yearForDate(schoolId, today, context);
    const dates = yearId ? await this.instructionalDatesThroughToday(schoolId, yearId, from, today, context) : null;
    if (!yearId || !dates) {
      throw new ServiceUnavailableException({ code: 'FOLLOW_UPS_CALENDAR_UNAVAILABLE', message: 'The school calendar could not be read, so the school days are not known' });
    }
    const schoolDays = [...dates].sort().slice(-window);
    const sources = { absences: 'available', referrals: 'not_recorded', selfRequests: 'not_recorded' } as const;
    const empty: FollowUpsResponse = { schoolId, date: today, schoolDays, items: [], total: 0, hasMore: false, sources };
    if (schoolDays.length === 0) return empty;

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const members = await this.yearMembers(client, schoolId, yearId, context);
    if (members.size === 0) return empty;
    const { byStudent, partial: dayPartial } = await this.schoolDayRecords(client, schoolId, schoolDays, members, context);
    let partial = dayPartial;
    const bare = bareAbsences(schoolDays, members, byStudent);

    const [marks, leave] = await Promise.all([
      this.explainedByMarks(client, bare, context),
      this.explainedByLeave(client, schoolId, schoolDays, context),
    ]);
    partial = partial || marks.partial || leave.partial;
    const unexplained = new Set(bare.map((b) => dayKey(b.studentId, b.date)).filter((k) => !marks.explained.has(k) && !leave.explained.has(k)));
    const found = followUpItems(schoolDays, today, members, byStudent, unexplained);
    const names = await this.resolveStudentNames(client, context.tenantId, found.map((f) => f.studentId));
    const items: FollowUpItem[] = sortFollowUps(found.map((f) => ({ ...f, studentName: names.get(f.studentId) || 'Unknown Student' })));
    const top = items.slice(page.offset, page.offset + page.limit);
    const next = page.offset + top.length;
    return {
      ...empty,
      items: top,
      total: items.length,
      hasMore: next < items.length,
      ...(next < items.length && { lastEvaluatedKey: encodeKey({ offset: next }) }),
      ...(partial && { partial: true as const }),
    };
  }

  /** A section mark of the day with a reason or a note explains the absence. */
  private async explainedByMarks(
    client: DynamoDBDocumentClient, bare: Array<{ studentId: string; date: string }>, context: RequestContext,
  ): Promise<{ explained: Set<string>; partial: boolean }> {
    const explained = new Set<string>();
    let partial = false;
    const BATCH = 10;
    for (let i = 0; i < bare.length; i += BATCH) {
      await Promise.all(bare.slice(i, i + BATCH).map(async ({ studentId, date }) => {
        try {
          const marks = await queryEveryPage<SectionAttendance>(async (startKey, limit) => {
            const page = await this.dynamoDBClient.queryGSI<SectionAttendance>(
              client, 'GSI2', GSIKeyBuilder.attendanceStudent(context.tenantId, studentId), `SEC_ATTEND#${date}#`, 'begins_with',
              undefined, undefined, undefined, limit, true, startKey,
            );
            return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
          });
          if (marks.some((m) => !!m.reason?.trim() || !!m.note?.trim())) explained.add(dayKey(studentId, date));
        } catch (err) {
          this.logger.warn(`follow-ups: section marks unreadable for date=${date}: ${err}`);
          partial = true;
        }
      }));
    }
    return { explained, partial };
  }

  /** Leave asked or approved for the day explains the absence (#1778); only read while student leave is on. */
  private async explainedByLeave(
    client: DynamoDBDocumentClient, schoolId: string, schoolDays: string[], context: RequestContext,
  ): Promise<{ explained: Set<string>; partial: boolean }> {
    const explained = new Set<string>();
    if (!(await academicFlagOn('acadStudentLeave', context.tenantId))) return { explained, partial: false };
    const first = schoolDays[0];
    const last = schoolDays[schoolDays.length - 1];
    try {
      // A request is keyed by its first day and lasts at most STUDENT_LEAVE_MAX_DAYS.
      const rows = await queryEveryPage<{ entityType: string; schoolId: string; studentId: string; fromDate: string; toDate: string; status: string; isActive?: boolean }>(async (startKey, limit) => {
        const r = await client.send(new QueryCommand({
          TableName: this.dynamoDBClient.getTableName(),
          IndexName: 'GSI1',
          KeyConditionExpression: 'gsi1pk = :pk AND gsi1sk BETWEEN :lo AND :hi',
          ExpressionAttributeValues: {
            ':pk': GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
            ':lo': GSIKeyBuilder.entitySort('STUDENT_LEAVE', addDaysUTC(first, -(STUDENT_LEAVE_MAX_DAYS - 1))),
            ':hi': GSIKeyBuilder.entitySort('STUDENT_LEAVE', `${last}~`),
          },
          Limit: limit,
          ExclusiveStartKey: startKey,
        }));
        return { items: (r.Items ?? []) as never[], lastEvaluatedKey: r.LastEvaluatedKey };
      });
      for (const l of rows) {
        if (l.entityType !== 'STUDENT_LEAVE' || l.isActive === false || l.schoolId !== schoolId) continue;
        if (l.status !== 'pending' && l.status !== 'approved') continue;
        for (const d of schoolDays) if (l.fromDate <= d && d <= l.toDate) explained.add(dayKey(l.studentId, d));
      }
      return { explained, partial: false };
    } catch (err) {
      this.logger.warn(`follow-ups: leave requests unreadable for ${schoolId}: ${err}`);
      return { explained, partial: true };
    }
  }

  /**
   * School-day records for `studentIds` over the dates, every page of each
   * date. A date that cannot be read makes the result `partial`, never zero.
   */
  private async schoolDayRecords(
    client: DynamoDBDocumentClient, schoolId: string, dates: string[], studentIds: { has(id: string): boolean }, context: RequestContext,
  ): Promise<{ byStudent: Map<string, SchoolAttendance[]>; partial: boolean }> {
    const byStudent = new Map<string, SchoolAttendance[]>();
    let partial = false;
    const FETCH_BATCH_SIZE = 10;
    const readDay = await this.openDays(client, context, schoolId, dates);
    for (let i = 0; i < dates.length; i += FETCH_BATCH_SIZE) {
      const batch = await Promise.all(dates.slice(i, i + FETCH_BATCH_SIZE).map(async (date) => {
        try {
          return await readDay(date);
        } catch (err) {
          this.logger.warn(`school-day read failed for date=${date}: ${err}`);
          partial = true;
          return [];
        }
      }));
      for (const records of batch) {
        for (const r of records) {
          if (!studentIds.has(r.studentId)) continue;
          const list = byStudent.get(r.studentId) ?? [];
          list.push(r);
          byStudent.set(r.studentId, list);
        }
      }
    }
    return { byStudent, partial };
  }

  /**
   * Get students below an attendance-rate threshold (default: the school
   * policy's `atRiskThresholdPct`). Rates follow the school's counting policy
   * (ACAD-1.B10); enrollments and each date are read in full. Every breaching
   * student is returned, worst first, a page at a time (ACAD-1.B11); the
   * default first page is today's top 20.
   */
  async getAttendanceAlerts(
    schoolId: string,
    academicYearId: string,
    threshold: number | undefined,
    startDate: string,
    endDate: string,
    context: RequestContext,
    page: { limit: number; offset: number } = { limit: 20, offset: 0 },
  ): Promise<{
    alerts: Array<{
      studentId: string;
      studentName: string;
      gradeLevel?: string;
      attendanceRate: number;
      totalDays: number;
      absentDays: number;
      expectedDays: number;
      coveragePct: number | null;
      trend: 'improving' | 'declining' | 'stable';
    }>;
    totalAtRiskCount: number;
    notKnownCount: number;
    hasMore: boolean;
    lastEvaluatedKey?: string;
    partial?: true;
  }> {
    this.logger.debug(`getAttendanceAlerts: entry, schoolId=${schoolId}, academicYearId=${academicYearId}, threshold=${threshold ?? 'policy'}, startDate=${startDate}, endDate=${endDate}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [policy, members, schoolDates] = await Promise.all([
      this.countingPolicy(schoolId, context),
      this.yearMembers(client, schoolId, academicYearId, context),
      this.instructionalDatesThroughToday(schoolId, academicYearId, startDate, endDate, context),
    ]);
    const limit = threshold ?? policy.atRiskThresholdPct;
    if (members.size === 0) return { alerts: [], totalAtRiskCount: 0, notKnownCount: 0, hasMore: false };

    const dates = schoolDates ?? enumerateDatesUTC(startDate, endDate);
    const { byStudent, partial } = await this.schoolDayRecords(client, schoolId, dates, new Set(members.keys()), context);

    // #1792: a student's rate is over their marked school days inside their
    // span; one never marked is "not known", counted, never skipped as fine.
    let notKnownCount = 0;
    const breaching: Array<{ studentId: string; attendanceRate: number; totalDays: number; absentDays: number; expectedDays: number; coveragePct: number | null; records: SchoolAttendance[] }> = [];
    for (const [studentId, member] of members) {
      const expected = expectedDatesFor(dates, member.spans);
      if (expected.length === 0) continue;
      const expectedSet = new Set(expected);
      const recs = (byStudent.get(studentId) ?? []).filter((r) => expectedSet.has(r.date));
      if (recs.length === 0) { notKnownCount++; continue; }
      const stats = weighSchoolDays(recs, policy);
      if (stats.rate < limit) {
        const m = measureAbsence(expected, recs, policy);
        breaching.push({ studentId, attendanceRate: stats.rate, totalDays: recs.length, absentDays: stats.absent, expectedDays: m.expectedDays, coveragePct: m.coveragePct, records: recs });
      }
    }
    breaching.sort((a, b) => a.attendanceRate - b.attendanceRate || a.studentId.localeCompare(b.studentId));
    const top = breaching.slice(page.offset, page.offset + page.limit);
    const next = page.offset + top.length;
    const names = await this.resolveStudentNames(client, context.tenantId, top.map(b => b.studentId));
    const alerts = top.map((b) => ({
      studentId: b.studentId,
      studentName: names.get(b.studentId) || 'Unknown Student',
      gradeLevel: members.get(b.studentId)?.gradeLevel,
      attendanceRate: b.attendanceRate,
      totalDays: b.totalDays,
      absentDays: b.absentDays,
      expectedDays: b.expectedDays,
      coveragePct: b.coveragePct,
      trend: computeRecentVsBaselineTrend(b.records, endDate, {}, policy),
    }));

    this.logger.debug(`getAttendanceAlerts: days=${dates.length}, breaching=${breaching.length}, returning=${alerts.length}, partial=${partial}`);
    return {
      alerts,
      totalAtRiskCount: breaching.length,
      notKnownCount,
      hasMore: next < breaching.length,
      ...(next < breaching.length && { lastEvaluatedKey: encodeKey({ offset: next }) }),
      ...(partial && { partial: true as const }),
    };
  }

  /**
   * ACAD-1.B10 (#1247.5, #1792) — students chronically absent this year:
   * marked absent on at least the policy's `chronicThresholdPct` of the school
   * days they were expected (instructional days in their enrollment span,
   * through today; excused counts per `chronicCountsExcused`). Fewer expected
   * days than the minimum: `tooNewCount`; not chronic but under half their days
   * marked: `notKnownCount`. Worst first, paged by offset; `total` is every
   * chronic student, not a page.
   */
  async getChronicAbsence(
    schoolId: string,
    academicYearId: string,
    startDate: string,
    endDate: string,
    context: RequestContext,
    page: { limit: number; offset: number },
  ): Promise<ChronicAbsenceResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [policy, members, schoolDates] = await Promise.all([
      this.countingPolicy(schoolId, context),
      this.yearMembers(client, schoolId, academicYearId, context),
      this.instructionalDatesThroughToday(schoolId, academicYearId, startDate, endDate, context),
    ]);
    // #1792: absences over the school days each student was expected (their
    // span), not the days a register was taken; recorded days only when the
    // calendar cannot be read, and the response says which.
    const denominator: 'expected' | 'recorded' = schoolDates ? 'expected' : 'recorded';
    const dates = schoolDates ?? enumerateDatesUTC(startDate, endDate);
    const { byStudent, partial } = members.size
      ? await this.schoolDayRecords(client, schoolId, dates, new Set(members.keys()), context)
      : { byStudent: new Map<string, SchoolAttendance[]>(), partial: false };

    let tooNewCount = 0;
    let notKnownCount = 0;
    const chronic: Array<{ studentId: string; attendanceRate: number; recordedDays: number; absentDays: number; expectedDays: number; coveragePct: number | null }> = [];
    for (const [studentId, member] of members) {
      const recs = byStudent.get(studentId) ?? [];
      let standing: string;
      let measure;
      if (schoolDates) {
        const expected = expectedDatesFor(schoolDates, member.spans);
        if (expected.length === 0) continue;
        measure = measureAbsence(expected, recs, policy, chronicDayWeight);
        standing = expectedAbsenceStanding(measure, policy, MIN_RECORDED_SCHOOL_DAYS);
      } else {
        const days = weighSchoolDays(recs, policy, chronicDayWeight);
        measure = { expectedDays: days.recorded, recordedDays: days.recorded, attended: days.attended, missed: Math.round((days.recorded - days.attended) * 10) / 10, markedRate: days.recorded ? days.rate : null, coveragePct: null };
        standing = absenceStanding(days.attended, days.recorded, policy, MIN_RECORDED_SCHOOL_DAYS);
      }
      if (standing === 'too_new') tooNewCount++;
      if (standing === 'not_known') notKnownCount++;
      if (standing !== 'chronic') continue;
      chronic.push({
        studentId,
        attendanceRate: measure.markedRate ?? 0,
        recordedDays: measure.recordedDays,
        absentDays: measure.missed,
        expectedDays: measure.expectedDays,
        coveragePct: measure.coveragePct,
      });
    }
    chronic.sort((a, b) => b.absentDays / Math.max(1, b.expectedDays) - a.absentDays / Math.max(1, a.expectedDays) || a.studentId.localeCompare(b.studentId));

    const slice = chronic.slice(page.offset, page.offset + page.limit);
    const names = await this.resolveStudentNames(client, context.tenantId, slice.map(c => c.studentId));
    const next = page.offset + slice.length;
    return {
      items: slice.map(c => ({ ...c, studentName: names.get(c.studentId) || 'Unknown Student', gradeLevel: members.get(c.studentId)?.gradeLevel })),
      total: chronic.length,
      tooNewCount,
      notKnownCount,
      denominator,
      chronicThresholdPct: policy.chronicThresholdPct,
      minimumRecordedDays: MIN_RECORDED_SCHOOL_DAYS,
      schoolDays: schoolDates ? schoolDates.length : null,
      hasMore: next < chronic.length,
      ...(next < chronic.length && { lastEvaluatedKey: encodeKey({ offset: next }) }),
      ...(partial && { partial: true as const }),
    };
  }

  /**
   * Batch per-student attendance trend for the roster sparkline.
   *
   * One read per date over the window (GSI3, every page), weighed by the
   * school's counting policy (ACAD-1.B10), then grouped per student. The
   * cost is per date, not per student, so there is no cap on the ids
   * (ACAD-5.B03, #1257.4); `all` returns every student in the caller's scope
   * instead of a list. Students with no records in the window are absent from
   * `trends`. A date whose read failed is listed in `unavailableDates` and the
   * result is `partial`, never a silently lower rate.
   */
  async getStudentTrends(
    schoolId: string,
    studentIds: string[],
    startDate: string,
    endDate: string,
    context: RequestContext,
    options: { all?: boolean } = {},
  ): Promise<{
    trends: Record<
      string,
      {
        rate: number;
        series: number[];
        trend: 'improving' | 'declining' | 'stable';
        totalDays: number;
        absentDays: number;
        expectedDays?: number;
        coveragePct?: number | null;
      }
    >;
    partial?: true;
    unavailableDates?: string[];
  }> {
    const requestedSet = new Set(studentIds.filter(Boolean));
    if ((!options.all && requestedSet.size === 0) || !startDate || !endDate) {
      return { trends: {} };
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const policy = await this.countingPolicy(schoolId, context);
    const dates = enumerateDatesUTC(startDate, endDate);
    const FETCH_BATCH_SIZE = 10;
    const allRecords: SchoolAttendance[] = [];
    const unavailable: string[] = [];
    const readDay = await this.openDays(client, context, schoolId, dates);
    for (let i = 0; i < dates.length; i += FETCH_BATCH_SIZE) {
      const batch = dates.slice(i, i + FETCH_BATCH_SIZE);
      const batchResults = await Promise.all(
        batch.map(async (date) => {
          try {
            return await readDay(date);
          } catch (err) {
            this.logger.warn(`getStudentTrends: GSI3 query failed for date=${date}: ${err}`);
            unavailable.push(date);
            return [];
          }
        }),
      );
      for (const items of batchResults) allRecords.push(...items);
    }

    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    const scopedRecords = this.dataScopeService.filterByStudentScope(scope, allRecords);
    const relevant = options.all ? scopedRecords : scopedRecords.filter((r) => requestedSet.has(r.studentId));

    const byStudent = new Map<string, SchoolAttendance[]>();
    for (const r of relevant) {
      let arr = byStudent.get(r.studentId);
      if (!arr) {
        arr = [];
        byStudent.set(r.studentId, arr);
      }
      arr.push(r);
    }

    const trends: Record<
      string,
      { rate: number; series: number[]; trend: 'improving' | 'declining' | 'stable'; totalDays: number; absentDays: number; expectedDays?: number; coveragePct?: number | null }
    > = {};
    // #1673: a student's trend counts only marks on school days inside their enrollment span.
    const basis = await this.expectedBasis(client, schoolId, undefined, startDate, endDate, context);
    for (const [studentId, allRecs] of byStudent) {
      const member = basis?.members.get(studentId);
      if (basis && !member) continue;
      const expected = member ? new Set(expectedDatesFor(basis!.dates, member.spans)) : undefined;
      const recs = expected ? allRecs.filter((r) => expected.has(r.date.slice(0, 10))) : allRecs;
      if (recs.length === 0) continue;
      const trend = computeStudentTrendFromRecords(recs, endDate, policy);
      trends[studentId] = expected
        ? { ...trend, expectedDays: expected.size, coveragePct: percent(new Set(recs.map((r) => r.date.slice(0, 10))).size, expected.size) }
        : trend;
    }

    this.logger.debug(
      `getStudentTrends: requested=${options.all ? 'all' : requestedSet.size}, days=${dates.length}, records=${relevant.length}, withData=${Object.keys(trends).length}, unavailable=${unavailable.length}`,
    );
    return unavailable.length ? { trends, partial: true, unavailableDates: unavailable.sort() } : { trends };
  }

  /**
   * School-wide per-student attendance rates for `GET /academics/students?include=attendanceRate`
   * (edforge#1615).
   *
   * Zero per-student N+1 reads: queries `GSI3` (`SCH_ATTEND#`) once per date in
   * the resolved window (batched 10 dates at a time, every page; capped at
   * `MAX_STUDENT_RATES_WINDOW_DAYS` = 366 days). Complete reads (`unavailable.length === 0`)
   * are cached per `(tenantId, schoolId, startDate, endDate)` for 60s (bounded
   * LRU, max 50 entries) so paginated student list calls avoid repeating
   * school-wide scans. `DataScopeService.filterByStudentScope`, `academicYearId`,
   * and `studentIds` filtering always run AFTER cache lookup.
   */
  async getStudentRates(
    schoolId: string,
    options: {
      studentIds?: string[];
      academicYearId?: string;
      termId?: string;
      startDate?: string;
      endDate?: string;
      scope?: DataScope;
      now?: Date;
    },
    context: RequestContext,
  ): Promise<{
    rates: Map<string, StudentListAttendanceRateDto>;
    partial: boolean;
    unavailableDates?: string[];
  }> {
    if (options.studentIds && options.studentIds.length === 0) {
      return { rates: new Map(), partial: false };
    }

    const { startDate, endDate } = await this.resolveStudentRatesWindow(schoolId, options, context);
    if (!startDate || !endDate || startDate > endDate) {
      return { rates: new Map(), partial: false };
    }

    const spanMs = Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`);
    const spanDays = Number.isNaN(spanMs) ? Number.NaN : Math.floor(spanMs / 86_400_000) + 1;
    if (Number.isNaN(spanDays) || spanDays > MAX_STUDENT_RATES_WINDOW_DAYS) {
      throw new BadRequestException({
        code: 'INVALID_DATE_RANGE',
        message: `Date range must not exceed ${MAX_STUDENT_RATES_WINDOW_DAYS} days`,
        meta: { startDate, endDate, maxDays: MAX_STUDENT_RATES_WINDOW_DAYS },
      });
    }

    const dates = enumerateDatesUTC(startDate, endDate);
    if (dates.length === 0) {
      return { rates: new Map(), partial: false };
    }

    const [resolved, scope] = await Promise.all([
      this.resolvedPolicy(schoolId, context),
      options.scope ? Promise.resolve(options.scope) : this.dataScopeService.resolveScope(context.userId, schoolId, context),
    ]);

    const cacheKey = `${context.tenantId}:${schoolId}:${startDate}:${endDate}`;
    const now = Date.now();
    const cached = this.studentRatesWindowCache.get(cacheKey);
    let allRecords: SchoolAttendance[];
    const unavailable: string[] = [];

    if (cached && now - cached.cachedAt < STUDENT_RATES_CACHE_TTL_MS) {
      // Refresh LRU position
      this.studentRatesWindowCache.delete(cacheKey);
      this.studentRatesWindowCache.set(cacheKey, cached);
      allRecords = cached.records;
    } else {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      const fetched: SchoolAttendance[] = [];
      const FETCH_BATCH_SIZE = 10;
      const readDay = await this.openDays(client, context, schoolId, dates);
      for (let i = 0; i < dates.length; i += FETCH_BATCH_SIZE) {
        const batch = dates.slice(i, i + FETCH_BATCH_SIZE);
        const batchResults = await Promise.all(
          batch.map(async (date) => {
            try {
              return await readDay(date);
            } catch (err) {
              this.logger.warn(`getStudentRates: GSI3 query failed for date=${date}: ${err}`);
              unavailable.push(date);
              return [];
            }
          }),
        );
        for (const items of batchResults) fetched.push(...items);
      }
      allRecords = fetched;
      if (unavailable.length === 0) {
        if (this.studentRatesWindowCache.size >= STUDENT_RATES_CACHE_MAX_SIZE) {
          const oldest = this.studentRatesWindowCache.keys().next().value;
          if (oldest !== undefined) this.studentRatesWindowCache.delete(oldest);
        }
        this.studentRatesWindowCache.set(cacheKey, { records: allRecords, cachedAt: now });
      }
    }

    const scopedRecords = this.dataScopeService.filterByStudentScope(scope, allRecords);
    const requestedSet = options.studentIds ? new Set(options.studentIds.filter(Boolean)) : undefined;
    const byStudent = new Map<string, SchoolAttendance[]>();
    for (const r of scopedRecords) {
      if (requestedSet && !requestedSet.has(r.studentId)) continue;
      if (options.academicYearId && r.academicYearId && r.academicYearId !== options.academicYearId) continue;
      const arr = byStudent.get(r.studentId);
      if (arr) arr.push(r);
      else byStudent.set(r.studentId, [r]);
    }

    const rates = new Map<string, StudentListAttendanceRateDto>();
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const basis = await this.expectedBasis(client, schoolId, options.academicYearId, startDate, endDate, context);
    if (basis) {
      // #1673: a student's rate is over the school days inside their enrollment
      // span. Orphan, pending, test and out-of-span records are not counted.
      const wanted = requestedSet ?? new Set(basis.members.keys());
      for (const studentId of wanted) {
        const member = basis.members.get(studentId);
        if (!member) continue;
        const m = studentAttendanceMetrics(
          expectedDatesFor(basis.dates, member.spans),
          (byStudent.get(studentId) ?? []).map((r) => ({ date: r.date, status: countedStatus(r) })),
          resolved.policy,
        );
        rates.set(studentId, {
          studentId,
          presentDays: m.attendedDays,
          recordedDays: m.recordedDays,
          rate: m.markedRate,
          expectedDays: m.expectedDays,
          attendedDays: m.attendedDays,
          expectedRate: m.expectedRate,
          markedRate: m.markedRate,
          coveragePct: m.coveragePct,
        });
      }
    } else {
      for (const [studentId, recs] of byStudent) {
        rates.set(studentId, computeStudentAttendanceRate(studentId, recs, resolved.policy, resolved.mode));
      }
    }

    this.logger.debug(
      `getStudentRates: schoolId=${schoolId} mode=${resolved.mode ?? 'default'} window=${startDate}..${endDate} days=${dates.length} withData=${rates.size} unavailable=${unavailable.length}`,
    );
    return {
      rates,
      partial: unavailable.length > 0,
      ...(unavailable.length ? { unavailableDates: unavailable.sort() } : {}),
    };
  }

  /**
   * Resolve the inclusive `[startDate, endDate]` attendance rate window anchored
   * to the school's local timezone (never UTC server clock).
   */
  private async resolveStudentRatesWindow(
    schoolId: string,
    options: { academicYearId?: string; termId?: string; startDate?: string; endDate?: string; now?: Date },
    context: RequestContext,
  ): Promise<{ startDate: string; endDate: string }> {
    if (options.startDate && options.endDate) {
      return { startDate: options.startDate, endDate: options.endDate };
    }
    const httpContext = {
      tenantId: context.tenantId,
      userId: context.userId,
      jwtToken: context.jwtToken,
      userRole: context.role,
    } as unknown as RequestContext;
    const timeZone = await this.identityClient?.getTenantTimezone?.(httpContext).catch(() => null) ?? null;
    const schoolToday = localIsoDate(timeZone, options.now);

    if (options.startDate) {
      return { startDate: options.startDate, endDate: schoolToday };
    }
    if (options.endDate) {
      return { startDate: addDaysUTC(options.endDate, -30), endDate: options.endDate };
    }

    if (options.termId && options.academicYearId) {
      const periods = await this.identityClient?.getGradingPeriods?.(schoolId, options.academicYearId, httpContext)
        .catch(() => []) ?? [];
      const term = periods.find((p) => p.termId === options.termId);
      if (term?.startDate) {
        const start = term.startDate.slice(0, 10);
        const rawEnd = term.endDate ? term.endDate.slice(0, 10) : schoolToday;
        return { startDate: start, endDate: rawEnd < schoolToday ? rawEnd : schoolToday };
      }
    }

    if (options.academicYearId) {
      const year = await this.identityClient?.getAcademicYear?.(schoolId, options.academicYearId, httpContext)
        .catch(() => null) ?? null;
      if (year?.startDate) {
        const start = year.startDate.slice(0, 10);
        const rawEnd = year.endDate ? year.endDate.slice(0, 10) : schoolToday;
        return { startDate: start, endDate: rawEnd < schoolToday ? rawEnd : schoolToday };
      }
    }

    return { startDate: addDaysUTC(schoolToday, -30), endDate: schoolToday };
  }

  // ============================================
  // Attendance Overview (Tasks 1.10-1.11)
  // ============================================

  /**
   * Get comprehensive attendance overview for a school
   * Single aggregate endpoint for the dashboard
   */
  async getAttendanceOverview(
    schoolId: string,
    academicYearId: string | undefined,
    date: string | undefined,
    context: RequestContext,
  ): Promise<any> {
    const trimmedDate = date?.trim();
    let zone: Promise<string | null> | undefined;
    const timeZone = () => (zone ??= Promise.resolve(this.identityClient?.getTenantTimezone?.(context)).then((z) => z ?? null, () => null));
    const effectiveDate = trimmedDate || localIsoDate(await timeZone());
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate) ||
      Number.isNaN(Date.parse(`${effectiveDate}T00:00:00Z`))
    ) {
      throw new BadRequestException('date query parameter must be in YYYY-MM-DD format');
    }
    const requestedYearId = academicYearId?.trim() || '';

    this.logger.debug(`getAttendanceOverview: entry, schoolId=${schoolId}, academicYearId=${requestedYearId || '[none]'}, date=${effectiveDate}`);
    // Check cache first — include tenantId and userId to prevent cross-tenant/cross-role leakage
    const cacheKey = `${context.tenantId}:${context.userId}:${schoolId}:${effectiveDate}:${requestedYearId}`;
    const cached = this.overviewCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < OVERVIEW_CACHE_TTL_MS) {
      this.logger.debug(`getAttendanceOverview: cache HIT`);
      return cached.data;
    }
    this.logger.debug(`getAttendanceOverview: cache MISS, computing`);
    // #1790: without a year there is no enrolment, so no expected days to average over.
    const effectiveAcademicYearId = requestedYearId || (await this.yearForDate(schoolId, effectiveDate, context)) || '';

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Resolve data scope for row-level security (Teacher → section-scoped)
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);

    // Pre-compute UTC-safe date strings
    const thirtyDaysAgoStr = addDaysUTC(effectiveDate, -30);
    const thirtyDaysAgo = new Date(`${thirtyDaysAgoStr}T00:00:00Z`);
    const ninetyDaysAgoStr = addDaysUTC(effectiveDate, -90);

    // ---- Run 3 independent tracks in parallel ----
    const [trendTrack, sectionCompletion, alertsResult, dayStatus, breakdowns, effectiveMode] = await Promise.all([

      // Track A: 30-day trend + academic year avg + today's summary
      (async () => {
        // Pre-fetch academic year info in parallel with trend
        // #1790: every window reads the same day set — the school calendar's days.
        const [schoolDays30, academicYear] = await Promise.all([
          this.getAttendanceTrend(schoolId, thirtyDaysAgoStr, effectiveDate, context, effectiveAcademicYearId || undefined, { schoolDays: true }),
          this.identityClient.getCurrentAcademicYear(schoolId, context).catch(() => null),
        ]);

        // Today's card shows the granular late/half_day/remote breakdown, so it
        // needs a section-granular call — the trend entries are computed
        // granular-OFF (the chart only needs the rate), so they can't be reused here.
        const todaySummary = await this.getDailyAttendanceSummary(
          schoolId, effectiveDate, context, effectiveAcademicYearId || undefined, undefined, true,
        );

        // #1674: weighted period aggregation — attended student-days over
        // expected student-days across the period, never a mean of daily rates.
        const trend = schoolDays30.filter((d) => d.dayState === undefined || d.dayState === 'recorded');
        const sevenDaysAgoStr = addDaysUTC(effectiveDate, -7);
        const last7 = schoolDays30.filter((d) => d.date > sevenDaysAgoStr);
        // Empty when the year cannot be read in full, so no part of it is shown as the whole.
        let yearDays: DailyAttendanceSummaryDto[] = schoolDays30;
        try {
          if (academicYear?.startDate && new Date(academicYear.startDate) < thirtyDaysAgo) {
            const extendedTrend = await this.getAttendanceTrend(
              schoolId, academicYear.startDate, dayBeforeUTC(thirtyDaysAgoStr), context, effectiveAcademicYearId || undefined, { schoolDays: true },
            );
            yearDays = [...extendedTrend, ...schoolDays30];
          }
        } catch (error) {
          this.logger.warn(`Failed to compute academic year average: ${error}`);
          yearDays = [];
        }
        const periodMetrics = {
          last7Days: periodMetric(last7),
          last30Days: periodMetric(schoolDays30),
          academicYear: periodMetric(yearDays),
        };
        // #1790: the rate among the students marked, null when nothing was
        // marked; how much was marked is periodMetrics' coveragePct.
        const periodAverages = {
          last7Days: periodMetrics.last7Days.markedRate,
          last30Days: periodMetrics.last30Days.markedRate,
          academicYear: periodMetrics.academicYear.markedRate,
        };

        return { trend, todaySummary, periodAverages, periodMetrics, schoolDays: schoolDays30.filter((d) => !d.offDay).map((d) => d.date) };
      })(),

      // Track B: each classroom's own attendance for the day (ACAD-1.B09)
      this.sectionCompletion(client, context, schoolId, effectiveAcademicYearId, effectiveDate, scope),

      // Track C: At-risk alerts
      this.getAttendanceAlerts(schoolId, effectiveAcademicYearId, undefined, ninetyDaysAgoStr, effectiveDate, context)
        .catch(error => {
          this.logger.warn(`Failed to compute at-risk students: ${error}`);
          return { alerts: [] as any[], totalAtRiskCount: 0, hasMore: false };
        }),

      // ACAD-7.B01 (#1247.3): the day's status from the school calendar.
      this.dayStatus(schoolId, effectiveAcademicYearId, effectiveDate, context),

      // ACAD-7.B07 (#1247.6): by grade and by weekday over the trend window.
      this.breakdowns(client, schoolId, effectiveAcademicYearId, thirtyDaysAgoStr, effectiveDate, context),

      this.resolvedPolicy(schoolId, context).then((p) => p.mode).catch((err) => {
        this.logger.warn(`overview attendance mode unavailable for ${schoolId}: ${(err as Error).message}`);
        return undefined;
      }),
    ]);

    // Destructure parallel results
    const { trend, todaySummary, periodAverages, periodMetrics, schoolDays } = trendTrack;
    const attendanceStreaks = await this.streaks(client, context, schoolId, schoolDays, effectiveDate, scope, timeZone);
    await this.applyRegisterPolicy(sectionCompletion, dayStatus, context.tenantId, effectiveMode);
    const atRiskStudents = alertsResult.alerts;
    const totalAtRiskCount = alertsResult.totalAtRiskCount;

    // 6. Absence breakdown from today's summary (no extra queries)
    const absenceBreakdown = {
      unexcused: todaySummary.absent,
      excused: todaySummary.excused,
      late: todaySummary.late,
      halfDay: todaySummary.halfDay,
      remote: (todaySummary as any).remote || 0,
    };

    // 7. Day-of-week pattern from trend data (pure computation, no queries)
    const dayOfWeekPattern: Record<string, { avgRate: number; avgAbsent: number }> = {};
    const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const dayGroups = new Map<string, { rates: number[]; absents: number[] }>();

    for (const dayData of trend.filter((d) => !d.offDay && d.attendanceRate !== null)) {
      const dayOfWeek = new Date(`${dayData.date}T00:00:00Z`).getUTCDay();
      const dayName = dayNames[dayOfWeek];
      let group = dayGroups.get(dayName);
      if (!group) {
        group = { rates: [], absents: [] };
        dayGroups.set(dayName, group);
      }
      group.rates.push(dayData.attendanceRate as number);
      group.absents.push(dayData.absent);
    }

    for (const [day, group] of dayGroups) {
      dayOfWeekPattern[day] = {
        avgRate: group.rates.length > 0
          ? Math.round(group.rates.reduce((s, r) => s + r, 0) / group.rates.length * 100) / 100
          : 0,
        avgAbsent: group.absents.length > 0
          ? Math.round(group.absents.reduce((s, a) => s + a, 0) / group.absents.length * 100) / 100
          : 0,
      };
    }

    const overview = {
      todaySummary,
      sectionCompletion,
      trend,
      periodAverages,
      periodMetrics,
      atRiskStudents,
      totalAtRiskCount,
      absenceBreakdown,
      dayOfWeekPattern,
      ...dayStatus,
      ...(breakdowns && { breakdowns }),
      ...(effectiveMode && { effectiveMode }),
      ...(attendanceStreaks && { attendanceStreaks }),
    };

    // Cache the result
    this.overviewCache.set(cacheKey, { data: overview, cachedAt: Date.now() });

    return overview;
  }

  /**
   * ACAD-7.B08 (#1247.7). No classroom meets on a non-instructional day. Under
   * `acadRegisterSections` (POL-A5 recommended default, off until signed),
   * only the classrooms due to register count towards the day's totals, so a
   * subject classroom is not reported missing.
   *
   * With the flag off, `expected` still follows the school's attendance mode
   * (#1611 T-1) but the totals are left as they are: under `daily_presence`
   * only the register classrooms are due (every meeting classroom when the
   * school designates none); under `per_section_granular` every meeting
   * classroom is.
   */
  private async applyRegisterPolicy(
    completion: SectionCompletion,
    day: { isInstructionalDay?: boolean },
    tenantId: string,
    mode?: AttendancePolicy,
  ): Promise<void> {
    if (completion.unavailable) return;
    if (day.isInstructionalDay === false) for (const s of completion.sections) if (s.meetsToday !== undefined) s.meetsToday = false;
    const flagOn = await academicFlagOn('acadRegisterSections', tenantId);
    const due = attendanceDue(completion.sections, day, flagOn, mode);
    if (!due) return;
    completion.sections.forEach((s, i) => { s.expected = due[i]; });
    if (flagOn) {
      completion.totalSections = due.filter(Boolean).length;
      completion.sectionsWithAttendance = completion.sections.filter((s, i) => due[i] && s.isComplete).length;
    }
  }

  /**
   * ACAD-7.B07 — grade and weekday breakdowns over [from, to]: the year's
   * enrolled students in scope (each by their own grade), their school-day
   * records on every page of each date, and the calendar's instructional days
   * and school week. Left out (not zero) when any input cannot be read.
   */
  private async breakdowns(
    client: DynamoDBDocumentClient, schoolId: string, academicYearId: string, from: string, to: string, context: RequestContext,
  ): Promise<AttendanceBreakdowns | undefined> {
    if (!this.schoolCalendar || !academicYearId) return undefined;
    try {
      const [calendar, policy, members] = await Promise.all([
        this.schoolCalendar.range(schoolId, { academicYearId, from, to }, context),
        this.countingPolicy(schoolId, context),
        this.yearMembers(client, schoolId, academicYearId, context),
      ]);
      const dates = calendar.days.filter((d) => d.isInstructionalDay).map((d) => d.date);
      const { byStudent, partial } = await this.schoolDayRecords(client, schoolId, dates, new Set(members.keys()), context);
      if (partial) return undefined;
      // #1792: the monthly return's membership; a record outside the student's span does not count.
      const grades = new Map([...members].map(([id, m]) => [id, m.gradeLevel]));
      const inSpan = [...byStudent].flatMap(([id, recs]) => recs.filter((r) => members.get(id)!.spans.some((sp) => sp.from <= r.date && r.date <= sp.to)));
      return attendanceBreakdowns(inSpan, grades, calendar.days, calendar.schoolWeek, policy);
    } catch (err) {
      this.logger.warn(`overview breakdowns unavailable for ${schoolId}: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * `{ isInstructionalDay, reason? }` for the date from the school calendar;
   * empty when the calendar cannot be read (unknown, not "instructional").
   */
  private async dayStatus(schoolId: string, academicYearId: string, date: string, context: RequestContext): Promise<{ isInstructionalDay?: boolean; reason?: string }> {
    if (!this.schoolCalendar) return {};
    try {
      const [day] = (await this.schoolCalendar.range(schoolId, { academicYearId: academicYearId || undefined, from: date, to: date }, context)).days;
      return day ? { isInstructionalDay: day.isInstructionalDay, ...(day.reason && { reason: day.reason }) } : {};
    } catch (err) {
      this.logger.warn(`overview day status unavailable for ${schoolId} ${date}: ${(err as Error).message}`);
      return {};
    }
  }

  /** #1895 — the good news; left out (not empty) when a marker read fails. */
  private async streaks(
    client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, schoolDays: readonly string[], today: string, scope: DataScope,
    zone: () => Promise<string | null>,
  ): Promise<AttendanceStreakDto[] | undefined> {
    try {
      const days = [...new Set(schoolDays)].filter((d) => d <= today);
      const timeZone = await zone();
      const perDay = await Promise.all(days.map((date) => queryEveryPage<SectionAttendanceTaken>(async (startKey, limit) => {
        const page = await this.dynamoDBClient.queryGSI<SectionAttendanceTaken>(
          client, 'GSI3', GSIKeyBuilder.attendanceDate(context.tenantId, schoolId, date), 'SEC_ATTEND_TAKEN#', 'begins_with',
          undefined, undefined, undefined, limit, true, startKey,
        );
        return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
      })));
      const markers = perDay.flat().filter((m) => m.entityType === 'SECTION_ATTENDANCE_TAKEN' && m.schoolId === schoolId);
      return attendanceStreaks(days, markers, today, timeZone, (id) => this.dataScopeService.isSectionInScope(scope, id));
    } catch (err) {
      this.logger.warn(`overview attendance streaks unavailable for ${schoolId}: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * ACAD-1.B09 (#1247.1/.2) — the year's active classrooms (every page, not
   * the first 200) and, for each, how many enrolled students have a record in
   * that classroom's own section attendance for the day. School-day records
   * say nothing about which classroom took the register.
   */
  private async sectionCompletion(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    schoolId: string,
    academicYearId: string,
    date: string,
    scope: DataScope,
  ): Promise<SectionCompletion> {
    const result: SectionCompletion = { totalSections: 0, sectionsWithAttendance: 0, sections: [] };
    const partition = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);
    const gsiPages = <T>(index: string, pk: string, sk: string, filter?: string, values?: Record<string, unknown>) =>
      queryEveryPage<T>(async (startKey, limit) => {
        const page = await this.dynamoDBClient.queryGSI<T>(
          client, index, pk, sk, 'begins_with', filter, values, undefined, limit, true, startKey,
        );
        return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
      });

    try {
      const sectionFilter = academicYearId
        ? 'entityType = :entityType AND academicYearId = :yearId'
        : 'entityType = :entityType';
      const sectionValues: Record<string, unknown> = academicYearId
        ? { ':entityType': 'SECTION', ':yearId': academicYearId }
        : { ':entityType': 'SECTION' };

      const [allSections, dayRecords, schoolWeek, calendarRow] = await Promise.all([
        gsiPages<CourseSection>(
          'GSI1', partition, 'SECTION#',
          sectionFilter,
          sectionValues,
        ),
        gsiPages<SectionAttendance>('GSI3', GSIKeyBuilder.attendanceDate(context.tenantId, schoolId, date), 'SEC_ATTEND#'),
        this.schoolCalendar ? this.schoolCalendar.schoolWeek(schoolId, context.tenantId, context) : Promise.resolve(undefined),
        Promise.resolve(this.identityClient?.getCalendarDate?.(schoolId, date, context)).catch(() => null),
      ]);
      const sections = allSections.filter(s => sectionOperational(s) && this.dataScopeService.isSectionInScope(scope, s.sectionId));
      result.totalSections = sections.length;

      const recordedBySection = new Map<string, Set<string>>();
      const attendingBySection = new Map<string, Set<string>>();
      const add = (bySection: Map<string, Set<string>>, record: SectionAttendance) => {
        const ids = bySection.get(record.sectionId) ?? new Set<string>();
        ids.add(record.studentId);
        bySection.set(record.sectionId, ids);
      };
      for (const record of dayRecords) {
        add(recordedBySection, record);
        if (record.status !== 'absent' && record.status !== 'excused') add(attendingBySection, record);
      }
      const markers = new Map(
        (await this.dynamoDBClient.batchGetItems<SectionAttendanceTaken>(
          client,
          sections.map(s => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.sectionAttendanceTaken(date, s.sectionId) })),
        )).map(m => [m.sectionId, m]),
      );

      const SEC_BATCH_SIZE = 10;
      for (let i = 0; i < sections.length; i += SEC_BATCH_SIZE) {
        const batch = sections.slice(i, i + SEC_BATCH_SIZE);
        const rosters = await Promise.all(batch.map(section =>
          gsiPages<SectionEnrollment>('GSI1', partition, `SEC_ENROLL#${section.sectionId}#`),
        ));
        batch.forEach((section, j) => {
          // #1724: the roster on this date, as `?date=` reads it, not the roster now.
          const roster = new Set(rosters[j].filter(e => associationCoversDate(e as never, date)).map(e => e.studentId));
          const recorded = recordedBySection.get(section.sectionId) ?? new Set<string>();
          const recordedCount = [...roster].filter(id => recorded.has(id)).length;
          const attending = attendingBySection.get(section.sectionId) ?? new Set<string>();
          const presentCount = [...roster].filter(id => attending.has(id)).length;
          const isComplete = roster.size > 0 && recordedCount >= roster.size;
          if (isComplete) result.sectionsWithAttendance++;
          const marker = markers.get(section.sectionId);
          result.sections.push({
            sectionId: section.sectionId,
            sectionNumber: section.sectionNumber,
            courseName: section.courseName || section.courseCode || 'Section',
            studentCount: roster.size,
            recordedCount,
            presentCount,
            isComplete,
            ...(marker?.takenBy && { takenBy: marker.takenBy }),
            ...(marker?.takenAt && { takenAt: marker.takenAt }),
            ...(schoolWeek && { meetsToday: meetsOn(section, date, schoolWeek, calendarRow?.isInstructionalDay) }),
            ...(section.keepsDailyRegister !== undefined && { keepsDailyRegister: section.keepsDailyRegister }),
          });
        });
      }
    } catch (error) {
      this.logger.warn(`Failed to compute section completion: ${error}`);
      return { ...result, unavailable: true };
    }
    return result;
  }

  // ============================================
  // Calendar Validation
  // ============================================

  /**
   * Validate an attendance date for the given school (`assertAttendanceDate`):
   * no future date, none outside every academic year, no non-instructional
   * day, and the school week when the calendar has no row for the date.
   *
   * Sprint C2 PR-B — when a non-instructional day is blocked, throws a
   * structured BadRequestException with `errorCode: DATE_NOT_INSTRUCTIONAL`
   * and a `details` payload carrying { date, reason, description? } so the
   * UI can render a specific reason ("Dashain holiday", "weekend", "Winter
   * Break vacation") instead of a generic 400.
   *
   * Reason taxonomy mirrors @edforge/pilot-fixtures' classification:
   *   holiday | vacation | weekend | break | non_instructional
   * (the last is the fall-through when nothing more specific can be derived
   * from the calendar event types.)
   */
  private async validateInstructionalDay(
    schoolId: string,
    date: string,
    context: RequestContext,
  ): Promise<void> {
    await assertAttendanceDate(date, identityAttendanceDateReads(this.identityClient, schoolId, date, context,
      (what, err) => this.logger.warn(`Attendance date check: ${what} unavailable for ${date}, allowing: ${(err as Error)?.message}`)));
  }

  /** One date's school-day rows, every page, with `SCHOOL_DAY_FIELDS` only. */
  private schoolDayRows(client: DynamoDBDocumentClient, tenantId: string, schoolId: string, date: string): Promise<SchoolAttendance[]> {
    return this.everyGSIPage<SchoolAttendance>(
      client, 'GSI3', GSIKeyBuilder.attendanceDate(tenantId, schoolId, date), 'SCH_ATTEND#',
      undefined, undefined, SCHOOL_DAY_FIELDS,
    );
  }

  /** `schoolDayRows`, answered from the stored day sheets when `acadAttendanceDaySheets` is on. */
  private openDays(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, dates: readonly string[]): Promise<DayReader> {
    return openSchoolDays({
      tableName: () => this.dynamoDBClient.getTableName(),
      client, context, schoolId, dates,
      readRows: (date) => this.schoolDayRows(client, context.tenantId, schoolId, date),
      logger: this.logger,
    });
  }

  private everyGSIPage<T>(
    client: DynamoDBDocumentClient, index: string, pk: string, skPrefix: string,
    filter?: string, values?: Record<string, unknown>, attributes?: readonly string[],
  ): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<T>(client, index, pk, skPrefix, 'begins_with', filter, values, undefined, limit, true, startKey, attributes);
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }

  /**
   * #1660: a school leader's decision on a directly recorded day that section
   * roll call disagrees with (see `planSchoolDayResolution`). The section side
   * is the day-state when there is one, else the day seeded from the marks.
   */
  async resolveSchoolDay(date: string, studentId: string, dto: ResolveSchoolDayDto, context: RequestContext): Promise<AttendanceResponseDto> {
    const scope = await this.dataScopeService.resolveScope(context.userId, dto.schoolId, context);
    if (scope.type !== 'school') {
      throw new ForbiddenException({ code: 'ATTENDANCE_RESOLUTION_FORBIDDEN', message: 'Only a school leader can resolve a school day.' });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const key = EntityKeyBuilder.schoolAttendance(date, studentId);
    const [row, day] = await Promise.all([
      this.dynamoDBClient.getItem<SchoolAttendance>(client, context.tenantId, key, true),
      this.dynamoDBClient.getItem<DayState>(client, context.tenantId, DayStateKeys.entityKey(date, studentId), true),
    ]);
    let sections: Pick<DayState, 'ownerSectionId' | 'schoolDay'> | undefined = day ?? undefined;
    if (!sections && row && row.derivedFrom !== 'section_attendance') {
      const marks = await this.everyGSIPage<SectionAttendance>(
        client, 'GSI2', GSIKeyBuilder.attendanceStudent(context.tenantId, studentId), `SEC_ATTEND#${date}#`,
        'schoolId = :schoolId', { ':schoolId': dto.schoolId },
      );
      if (marks.length) {
        if (!this.policyResolver) throw new Error('AttendanceService: AttendancePolicyResolverService is not provided');
        let effectiveMode;
        try {
          ({ effectiveMode } = await this.policyResolver.resolveEffectivePolicy(dto.schoolId, context, { strict: true }));
        } catch (err) {
          this.logger.warn(`resolveSchoolDay: attendance policy read failed for ${dto.schoolId}: ${(err as Error).message}`);
          throw new ServiceUnavailableException({
            code: 'ATTENDANCE_POLICY_UNAVAILABLE',
            message: 'The school attendance policy could not be read. Try again; nothing was saved.',
          });
        }
        sections = seedDayState({ schoolId: dto.schoolId, studentId, date }, effectiveMode, marks.map((m) => ({
          sectionId: m.sectionId, status: m.status, reason: m.reason, environment: m.educationalEnvironment, createdAt: m.createdAt, version: m.version,
        })));
      }
    }
    const now = new Date().toISOString();
    const plan = planSchoolDayResolution(row, dto.schoolId, dto, sections, context.userId, now);
    try {
      await this.academicAudit().commit(client, context, [{
        Update: {
          TableName: this.dynamoDBClient.getTableName(),
          Key: { tenantId: context.tenantId, entityKey: key },
          UpdateExpression: plan.updateExpression,
          ConditionExpression: plan.condition,
          ExpressionAttributeNames: plan.names,
          ExpressionAttributeValues: plan.values,
        },
      }], [{
        schoolId: dto.schoolId,
        action: 'SCHOOL_ATTENDANCE_RESOLVED',
        target: { type: 'StudentSchoolAttendanceEvent', id: key },
        before: plan.before,
        after: plan.after,
        ...(dto.reason && { reason: dto.reason }),
      }]);
    } catch (error) {
      const e = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
      if (e?.name === 'TransactionCanceledException' && e.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed') {
        throw new ConflictException({ code: 'ATTENDANCE_VERSION_CONFLICT', message: 'This day changed since you loaded it. Refresh and try again.' });
      }
      throw error;
    }
    const saved = await this.dynamoDBClient.getItem<SchoolAttendance>(client, context.tenantId, key, true);
    return this.toAttendanceResponse(saved!);
  }

  /**
   * Convert Attendance entity to response DTO using mapper
   */
  private toAttendanceResponse(attendance: SchoolAttendance): AttendanceResponseDto {
    return attendanceEntityToDto(attendance);
  }
}

const KNOWN_ATTENDANCE_STATUSES = new Set<string>(attendanceStatusSchema.options);

/** numerator ÷ denominator as a percentage to two decimals; null without a denominator. */
function percent2(numerator: number, denominator: number): number | null {
  return denominator > 0 ? Math.min(100, Math.round((numerator / denominator) * 10000) / 100) : null;
}

function unavailableDay(schoolId: string, date: string): DailyAttendanceSummaryDto {
  return {
    schoolId, date, totalStudents: 0, totalRecorded: 0, present: 0, absent: 0, late: 0, excused: 0, halfDay: 0,
    attendanceRate: null, expectedRate: null, markedRate: null, dayState: 'unavailable',
  };
}

/**
 * #1674: a period's attendance from its days — attended student-days over
 * expected student-days. Days whose read failed or that carry no expected
 * students are left out and counted in `unavailableDays`.
 */
export function periodMetric(days: ReadonlyArray<DailyAttendanceSummaryDto>): {
  schoolDays: number; unmarkedDays: number; unavailableDays: number; offDaysWithRecords: number;
  expectedRate: number | null; markedRate: number | null; coveragePct: number | null;
} {
  let expected = 0;
  let recorded = 0;
  let attended = 0;
  let schoolDays = 0;
  let unavailableDays = 0;
  let offDaysWithRecords = 0;
  for (const d of days) {
    if (d.offDay) { offDaysWithRecords++; continue; }
    if (d.dayState === 'unavailable' || d.expectedStudents === undefined) { unavailableDays++; continue; }
    schoolDays++;
    expected += d.expectedStudents;
    recorded += d.recordedStudents ?? 0;
    attended += d.attendedWeight ?? 0;
  }
  return {
    schoolDays,
    unmarkedDays: days.filter((d) => d.dayState === 'unmarked').length,
    unavailableDays,
    offDaysWithRecords,
    expectedRate: percent(attended, expected),
    markedRate: percent(attended, recorded),
    coveragePct: percent(recorded, expected),
  };
}
