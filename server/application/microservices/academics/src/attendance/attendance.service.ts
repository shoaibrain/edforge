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
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  Optional,
} from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { decodeKey, encodeKey, localIsoDate, queryEveryPage, type AcademicAuditEvent, academicFlagOn } from '@app/common-utils';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService, type DataScope } from '../common/services/data-scope.service';
import { AttendancePolicyResolverService } from './attendance-policy-resolver.service';
import { drainSectionAttendanceForDate, granularStudentSets, drainStudentSectionAttendance, granularDateSets } from '../common/services/section-attendance-granular.util';
import {
  SchoolAttendance,
  createSchoolAttendanceEntity,
} from '../common/entities/school-attendance.entity';
import { createStudentMonthlyAttendanceEntity } from '../common/entities/student-monthly-attendance.entity';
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
  CreateAttendanceDto,
  BulkAttendanceDto,
  UpdateAttendanceDto,
  AttendanceResponseDto,
  ChronicAbsenceResponseDto,
  DailyAttendanceSummaryDto,
  StudentAttendanceSummaryDto,
  StudentListAttendanceRateDto,
  BulkAttendanceResponseDto,
  PresenceLockResponseDto,
  StudentMonthlyAttendanceAggregateDto,
  IemisAttendanceExportResponseDto,
  IemisAttendanceExportRowDto,
  attendanceRateWeight,
  attendanceRate,
  absenceStanding,
  chronicDayWeight,
  MIN_RECORDED_SCHOOL_DAYS,
  PLATFORM_ATTENDANCE_COUNTING_POLICY,
  type AttendanceCountingPolicy,
  type AttendancePolicy,
  type SchoolCalendarDay,
  type AttendanceBreakdownsDto as AttendanceBreakdowns,
} from '@aibrains/shared-types';
import {
  attendanceEntityToDto,
  createAttendanceDtoToEntity,
  createBulkAttendanceResponse,
} from '../common/mappers';
import { AcademicsEventsService } from '../common/services/academics-events.service';
import { IdentityClientService, CalendarDateResponse } from '../common/services/identity-client.service';
import { deriveNonInstructionalReason, meetsOn } from '../common/school-calendar';
import { SchoolCalendarService } from '../common/services/school-calendar.service';
import { listAttendance } from './attendance-list';
import { attendanceDue } from './attendance-due';
import { attendanceBacklog } from './attendance-backlog';
import type { AttendanceBacklogResponseDto, AttendanceListItemDto, AttendanceListQueryDto } from '@aibrains/shared-types';

const POLICY_CACHE_TTL_MS = 60_000;
const STUDENT_RATES_CACHE_TTL_MS = 60_000;
const STUDENT_RATES_CACHE_MAX_SIZE = 50;
export const MAX_STUDENT_RATES_WINDOW_DAYS = 366;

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

// Type alias for backward compatibility
type RecordAttendanceDto = CreateAttendanceDto;

// In-memory calendar date cache entry
interface CalendarCacheEntry {
  data: CalendarDateResponse | null;
  cachedAt: number;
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

const CALENDAR_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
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
    for (const r of counted) out.set(key(r), [...(out.get(key(r)) ?? []), r]);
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
  records: ReadonlyArray<Pick<SchoolAttendance, 'status'>>,
  policy: AttendanceCountingPolicy = PLATFORM_ATTENDANCE_COUNTING_POLICY,
  weigh: (status: string, policy: AttendanceCountingPolicy) => number = attendanceRateWeight,
): { attended: number; absent: number; recorded: number; rate: number } {
  let attended = 0;
  let absent = 0;
  for (const r of records) {
    attended += weigh(r.status, policy);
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
  records: ReadonlyArray<Pick<SchoolAttendance, 'date' | 'status'>>,
  policy: AttendanceCountingPolicy = PLATFORM_ATTENDANCE_COUNTING_POLICY,
  mode?: AttendancePolicy,
): StudentListAttendanceRateDto {
  if (records.length === 0) {
    return { studentId, presentDays: 0, recordedDays: 0, rate: null };
  }
  if (mode === 'daily_presence') {
    const bestByDate = new Map<string, number>();
    for (const r of records) {
      const weight = attendanceRateWeight(r.status, policy);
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

@Injectable()
export class AttendanceService {
  private readonly logger = new Logger(AttendanceService.name);
  private readonly calendarCache = new Map<string, CalendarCacheEntry>();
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
   * Record attendance for a single student
   * Task 1.4: Denormalizes studentName from enrollment lookup
   */
  async recordAttendance(
    recordDto: RecordAttendanceDto,
    context: RequestContext
  ): Promise<AttendanceResponseDto> {
    this.logger.debug(`recordAttendance: entry, studentId=${recordDto.studentId}, schoolId=${recordDto.schoolId}, date=${recordDto.date}, status=${recordDto.status}`);

    // Calendar-aware validation: block attendance on non-instructional days (SP5-2)
    await this.validateInstructionalDay(recordDto.schoolId, recordDto.date, context);

    // Write authorization: verify student is in user's data scope
    const scope = await this.dataScopeService.resolveScope(context.userId, recordDto.schoolId, context);
    if (!this.dataScopeService.isStudentInScope(scope, recordDto.studentId)) {
      throw new ForbiddenException('You do not have access to record attendance for this student');
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const now = new Date().toISOString();
    const attendanceId = uuid();

    // Check if attendance already exists for this date
    const existing = await this.dynamoDBClient.getItem<SchoolAttendance>(
      client,
      context.tenantId,
      EntityKeyBuilder.schoolAttendance(recordDto.date, recordDto.studentId)
    );

    if (existing) {
      // Update existing record
      return this.updateAttendance(
        recordDto.date,
        recordDto.studentId,
        {
          status: recordDto.status,
          checkInTime: recordDto.checkInTime,
          checkOutTime: recordDto.checkOutTime,
          notes: recordDto.notes,
          excuseReason: recordDto.excuseReason,
        },
        context
      );
    }

    // Resolve student name via cached batch lookup
    const nameMap = await this.resolveStudentNames(client, context.tenantId, [recordDto.studentId]);
    const studentName = nameMap.get(recordDto.studentId);

    // Convert DTO to entity fields using mapper
    const entityData = createAttendanceDtoToEntity(recordDto);

    const attendance = createSchoolAttendanceEntity(
      context.tenantId,
      attendanceId,
      recordDto.studentId,
      recordDto.schoolId,
      recordDto.date,
      {
        ...entityData,
        studentName,
        recordedBy: context.userId,
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      }
    );

    await this.academicAudit().put(client, context, attendance, undefined, schoolMarkEvent(recordDto.schoolId, attendance.entityKey, undefined, attendance));

    this.logger.log(`Attendance recorded: ${recordDto.studentId} on ${recordDto.date}`);

    // Publish event (non-blocking)
    this.eventsService.publishAttendanceRecorded(
      context.tenantId,
      recordDto.studentId,
      recordDto.schoolId,
      recordDto.date,
      recordDto.status,
    ).catch(err => this.logger.error('Failed to publish AttendanceRecorded event', err));

    return this.toAttendanceResponse(attendance);
  }

  /**
   * Record attendance in bulk (for a class/section)
   * Task 1.4: Denormalizes studentName from enrollment records
   */
  async recordBulkAttendance(
    bulkDto: BulkAttendanceDto,
    context: RequestContext
  ): Promise<BulkAttendanceResponseDto> {
    this.logger.debug(`recordBulkAttendance: entry, schoolId=${bulkDto.schoolId}, date=${bulkDto.date}, batchSize=${bulkDto.records.length}`);

    // Calendar-aware validation: block attendance on non-instructional days (SP5-2)
    await this.validateInstructionalDay(bulkDto.schoolId, bulkDto.date, context);

    // Write authorization: verify all students are in user's data scope (reject entire batch if any is out of scope)
    const writeScope = await this.dataScopeService.resolveScope(context.userId, bulkDto.schoolId, context);
    for (const record of bulkDto.records) {
      if (!this.dataScopeService.isStudentInScope(writeScope, record.studentId)) {
        throw new ForbiddenException(
          `You do not have access to record attendance for student ${record.studentId}`,
        );
      }
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const now = new Date().toISOString();

    const results = {
      created: 0,
      updated: 0,
      errors: [] as Array<{ studentId: string; error: string }>,
    };

    // Resolve student names via cached batch lookup (replaces N+1 getItem calls)
    const studentIds = bulkDto.records.map(r => r.studentId);
    // Prefer DTO-provided names, then fall back to cached batch resolution
    const dtoNameMap = new Map<string, string>();
    for (const r of bulkDto.records) {
      if ((r as any).studentName) dtoNameMap.set(r.studentId, (r as any).studentName);
    }
    const idsNeedingLookup = studentIds.filter(id => !dtoNameMap.has(id));
    const resolvedNames = idsNeedingLookup.length > 0
      ? await this.resolveStudentNames(client, context.tenantId, idsNeedingLookup)
      : new Map<string, string>();
    // Merge: DTO names take priority
    const studentNameMap = new Map([...resolvedNames, ...dtoNameMap]);

    // Ticket 10: Batch-check existence instead of N sequential getItem calls
    const existingKeys = bulkDto.records.map(r => ({
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.schoolAttendance(bulkDto.date, r.studentId),
    }));
    let existingRecords: SchoolAttendance[] = [];
    try {
      existingRecords = await this.dynamoDBClient.batchGetItems<SchoolAttendance>(client, existingKeys);
    } catch (error) {
      this.logger.warn(`Batch existence check failed, falling back to individual checks: ${error}`);
    }
    // Build lookup map for no-op detection (Ticket 15)
    const existingMap = new Map<string, SchoolAttendance>();
    for (const a of existingRecords) {
      existingMap.set(a.studentId, a);
    }

    for (const record of bulkDto.records) {
      try {
        const resolvedName = studentNameMap.get(record.studentId);
        const existing = existingMap.get(record.studentId);

        if (existing) {
          // Skip update if nothing changed (no-op detection)
          if (existing.status === record.status &&
              (existing.note || null) === (record.notes || null) &&
              (existing.checkInTime || null) === (record.checkInTime || null)) {
            results.updated++;
            continue;
          }

          const updateExpr = 'SET #status = :status, checkInTime = :checkInTime, note = :note, studentName = :studentName, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = if_not_exists(#version, :zero) + :inc';
          const updateValues: Record<string, any> = {
            ':status': record.status,
            ':checkInTime': record.checkInTime || null,
            ':note': record.notes || null,
            ':studentName': resolvedName,
            ':updatedAt': now,
            ':updatedBy': context.userId,
            ':inc': 1,
            ':zero': 0,
          };
          await this.academicAudit().update(
            client,
            context,
            EntityKeyBuilder.schoolAttendance(bulkDto.date, record.studentId),
            updateExpr,
            updateValues,
            undefined,
            { '#status': 'status', '#version': 'version' },
            schoolMarkEvent(bulkDto.schoolId, EntityKeyBuilder.schoolAttendance(bulkDto.date, record.studentId), existing, { status: record.status, note: record.notes }),
          );
          results.updated++;
        } else {
          // Create new — use condition expression to prevent TOCTOU race
          // If another concurrent request created this record between our batchGetItems
          // and this putItem, the condition fails and we fall through to update.
          const attendanceId = uuid();
          const attendance = createSchoolAttendanceEntity(
            context.tenantId,
            attendanceId,
            record.studentId,
            bulkDto.schoolId,
            bulkDto.date,
            {
              academicYearId: '',
              status: record.status,
              studentName: resolvedName,
              checkInTime: record.checkInTime,
              note: record.notes,
              recordedBy: context.userId,
              createdAt: now,
              createdBy: context.userId,
              updatedAt: now,
              updatedBy: context.userId,
              version: 1,
            }
          );

          try {
            await this.academicAudit().put(client, context, attendance, 'attribute_not_exists(entityKey)', schoolMarkEvent(bulkDto.schoolId, attendance.entityKey, undefined, attendance));
            results.created++;
          } catch (putError: any) {
            if (putError.name === 'ConditionalCheckFailedException') {
              // Record was created by a concurrent request — fall through to update
              this.logger.debug(`Concurrent create detected for student ${record.studentId} on ${bulkDto.date}, falling through to update`);
              const updateExpr = 'SET #status = :status, checkInTime = :checkInTime, note = :note, studentName = :studentName, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = if_not_exists(#version, :zero) + :inc';
              const updateValues: Record<string, any> = {
                ':status': record.status,
                ':checkInTime': record.checkInTime || null,
                ':note': record.notes || null,
                ':studentName': resolvedName,
                ':updatedAt': now,
                ':updatedBy': context.userId,
                ':inc': 1,
                ':zero': 0,
              };
              await this.academicAudit().update(
                client,
                context,
                attendance.entityKey,
                updateExpr,
                updateValues,
                undefined,
                { '#status': 'status', '#version': 'version' },
                schoolMarkEvent(bulkDto.schoolId, attendance.entityKey, undefined, attendance),
              );
              results.updated++;
            } else {
              throw putError;
            }
          }
        }
      } catch (error: any) {
        results.errors.push({
          studentId: record.studentId,
          error: error.message,
        });
      }
    }

    this.logger.debug(`recordBulkAttendance: completed, created=${results.created}, updated=${results.updated}, errors=${results.errors.length}`);
    this.logger.log(`Bulk attendance recorded: ${results.created} created, ${results.updated} updated for ${bulkDto.date}`);

    // Publish bulk event (non-blocking)
    const presentCount = bulkDto.records.filter(r => r.status === 'present').length;
    const absentCount = bulkDto.records.filter(r => r.status === 'absent').length;
    this.eventsService.publishBulkAttendanceRecorded(
      context.tenantId,
      bulkDto.schoolId,
      bulkDto.date,
      results.created + results.updated,
      presentCount,
      absentCount,
    ).catch(err => this.logger.error('Failed to publish BulkAttendanceRecorded event', err));

    return createBulkAttendanceResponse(bulkDto.date, bulkDto.schoolId, results);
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
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    const scopedLocks = this.dataScopeService.filterByStudentScope(scope, locks);

    this.logger.debug(`getPresenceLocks: school=${schoolId} date=${date} locks=${scopedLocks.length}/${locks.length}`);
    return { schoolId, date, locks: scopedLocks };
  }

  /**
   * Recompute (idempotent) the per-student monthly attendance aggregates for a
   * school + month from the daily SCH_ATTEND aggregate — persisting one
   * MONTHLY_ATTEND row per student and returning them. The reusable aggregation
   * pass (callable by a scheduled job or on-demand by the export). Logged.
   *
   * Day counts: any ATTENDING status (present/late/tardy/remote/half_day/
   * early_departure) counts as a present day; absent and excused are their own
   * buckets. totalSchoolDays = present+absent+excused (recorded-days proxy; a
   * calendar-instructional-day denominator is a future refinement).
   */
  async recomputeMonthlyForSchool(
    schoolId: string,
    yearMonth: string,
    academicYearId: string | undefined,
    context: RequestContext,
  ): Promise<StudentMonthlyAttendanceAggregateDto[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Aggregate the month from the daily SCH_ATTEND rows via a SCHOOL-SCOPED GSI3
    // query per date (bounded by enrollment, never a tenant-wide base-table scan),
    // draining every page so a large school is never silently truncated.
    const [yStr, mStr] = yearMonth.split('-');
    const daysInMonth = new Date(parseInt(yStr, 10), parseInt(mStr, 10), 0).getDate();

    // Safety net only: one school's daily SCH_ATTEND rows ≈ its enrollment, so a
    // single date paging past 50k rows means something is wrong — fail loud rather
    // than persist a partial month (see the drain + throw below).
    const MAX_PAGES_PER_DAY = 50;

    const byStudent = new Map<string, { studentName?: string; academicYearId?: string; present: number; absent: number; excused: number }>();
    let totalRows = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      const date = `${yearMonth}-${String(d).padStart(2, '0')}`;
      // Drain ALL pages for the day — a compliance export must never silently
      // truncate. queryGSI returns a cursor (it does not auto-drain), so a large
      // school (>1000 students) would otherwise lose every student past the first
      // page. lastEvaluatedKey is base64; exclusiveStartKey takes the decoded object.
      let startKey: Record<string, unknown> | undefined;
      let pages = 0;
      do {
        const page = await this.dynamoDBClient.queryGSI<SchoolAttendance>(
          client,
          'GSI3',
          GSIKeyBuilder.attendanceDate(context.tenantId, schoolId, date),
          'SCH_ATTEND#',
          'begins_with',
          undefined,
          undefined,
          undefined,
          1000,
          true,
          startKey,
        );
        for (const r of page.items) {
          totalRows++;
          const a = byStudent.get(r.studentId) ?? { present: 0, absent: 0, excused: 0 };
          if (r.studentName) a.studentName = r.studentName;
          if (r.academicYearId) a.academicYearId = r.academicYearId;
          if (r.status === 'absent') a.absent++;
          else if (r.status === 'excused') a.excused++;
          else a.present++; // present + any attending status → a present day
          byStudent.set(r.studentId, a);
        }
        startKey = page.lastEvaluatedKey
          ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString())
          : undefined;
        pages++;
        if (startKey && pages >= MAX_PAGES_PER_DAY) {
          throw new InternalServerErrorException(
            `recomputeMonthlyForSchool: school=${schoolId} ${date} exceeded ${MAX_PAGES_PER_DAY} pages (>${MAX_PAGES_PER_DAY * 1000} daily rows); aborting to avoid a partial IEMiS export`,
          );
        }
      } while (startKey);
    }

    const now = new Date().toISOString();
    const results: StudentMonthlyAttendanceAggregateDto[] = [];
    for (const [studentId, a] of byStudent) {
      const totalSchoolDays = a.present + a.absent + a.excused;
      const ay = a.academicYearId ?? academicYearId;
      // Deterministic id so re-runs are byte-stable (the row is owned wholesale
      // by recompute via putItem on a deterministic entityKey; no CAS).
      const monthlyId = `${schoolId}-${yearMonth}-${studentId}`;
      const entity = createStudentMonthlyAttendanceEntity(
        context.tenantId, monthlyId, studentId, schoolId, yearMonth,
        {
          studentName: a.studentName,
          academicYearId: ay,
          presentDays: a.present,
          absentDays: a.absent,
          excusedDays: a.excused,
          totalSchoolDays,
          computedAt: now,
          createdAt: now,
          createdBy: context.userId,
          updatedAt: now,
          updatedBy: context.userId,
          version: 1,
        },
      );
      await this.dynamoDBClient.putItem(client, entity);
      results.push({
        studentId, studentName: a.studentName, schoolId, academicYearId: ay, yearMonth,
        presentDays: a.present, absentDays: a.absent, excusedDays: a.excused, totalSchoolDays, computedAt: now,
      });
    }

    this.logger.log(`recomputeMonthlyForSchool: school=${schoolId} month=${yearMonth} students=${results.length} from ${totalRows} daily rows`);
    return results;
  }

  /**
   * IEMiS attendance export (Layer 4): recompute the month's per-student
   * aggregates (fresh + persisted) and shape them into IEMiS rows. Row-level
   * scoped defensively (the route is export-gated to Principal/VP/admin).
   * gradeLevel is enriched from the AY enrollment (school-local grade); the
   * canonical CEHRD projection happens at the deferred file-generation boundary.
   */
  async getIemisAttendanceExport(
    schoolId: string,
    yearMonth: string,
    academicYearId: string | undefined,
    context: RequestContext,
  ): Promise<IemisAttendanceExportResponseDto> {
    const aggregates = await this.recomputeMonthlyForSchool(schoolId, yearMonth, academicYearId, context);
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    const scoped = this.dataScopeService.filterByStudentScope(scope, aggregates);

    // Grade per student from enrollment — IEMiS Flash II is grade-segmented. This
    // is the school-LOCAL grade; the canonical CEHRD grade projection is applied at
    // the deferred file-generation boundary (report-time projection), not here.
    const gradeByStudent = new Map<string, string>();
    if (academicYearId) {
      try {
        const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
        // Drain ALL enrollment pages — same gap as the monthly recompute above: a
        // single queryGSI(...,1000) would leave every student past the first page
        // without a gradeLevel, silently producing a grade-incomplete (but
        // successful-looking) export for a school with >1000 students. The 50-page
        // cap is a safety net (50k enrolled in one school is impossible) — fail loud
        // rather than ship a partial grade dimension.
        const MAX_PAGES = 50;
        let startKey: Record<string, unknown> | undefined;
        let pages = 0;
        do {
          const enr = await this.dynamoDBClient.queryGSI<Enrollment>(
            client,
            'GSI1',
            GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
            `ENROLLMENT#${academicYearId}`,
            'begins_with',
            'entityType = :entityType',
            { ':entityType': 'ENROLLMENT' },
            undefined,
            1000,
            true,
            startKey,
          );
          for (const e of enr.items) if (e.gradeLevel) gradeByStudent.set(e.studentId, e.gradeLevel);
          startKey = enr.lastEvaluatedKey
            ? JSON.parse(Buffer.from(enr.lastEvaluatedKey, 'base64').toString())
            : undefined;
          pages++;
          if (startKey && pages >= MAX_PAGES) {
            throw new InternalServerErrorException(
              `getIemisAttendanceExport: school=${schoolId} enrollment exceeded ${MAX_PAGES} pages (>${MAX_PAGES * 1000} rows); aborting to avoid a grade-incomplete IEMiS export`,
            );
          }
        } while (startKey);
      } catch (err) {
        // A genuine read failure degrades (grades are supplementary) — but our own
        // deliberate fail-loud truncation abort must never be swallowed.
        if (err instanceof InternalServerErrorException) throw err;
        this.logger.warn(`getIemisAttendanceExport: grade enrichment read failed for ${schoolId} ${yearMonth}; rows omit gradeLevel: ${(err as Error).message}`);
      }
    }

    const rows: IemisAttendanceExportRowDto[] = scoped.map(a => ({
      studentId: a.studentId,
      studentName: a.studentName,
      gradeLevel: gradeByStudent.get(a.studentId),
      presentDays: a.presentDays,
      absentDays: a.absentDays,
      excusedDays: a.excusedDays,
      totalSchoolDays: a.totalSchoolDays,
    }));
    return {
      schoolId,
      yearMonth,
      generatedAt: new Date().toISOString(),
      rowCount: rows.length,
      rows,
    };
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

  /** #1628 R4B-3: a day's records with status, classroom, paging and guardian-contact options. */
  async listAttendance(query: AttendanceListQueryDto, context: RequestContext): Promise<PaginatedResult<AttendanceListItemDto>> {
    return listAttendance(
      { dynamoDBClient: this.dynamoDBClient, dataScope: this.dataScopeService, identityClient: this.identityClient },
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
  async getStudentAttendance(
    studentId: string,
    startDate: string | undefined,
    endDate: string | undefined,
    context: RequestContext,
    schoolId?: string,
  ): Promise<AttendanceResponseDto[]> {
    this.logger.debug(`getStudentAttendance: entry, studentId=${studentId}, startDate=${startDate}, endDate=${endDate}, schoolId=${schoolId || 'not provided'}`);
    // Row-level security: if schoolId is available, check scope
    if (schoolId) {
      const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
      if (!(await this.dataScopeService.checkStudentInScope(scope, studentId, context))) {
        return []; // Out of scope — return empty for graceful degradation
      }
    }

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
      return rows.filter(a => a.date >= startDate && a.date <= endDate).map(a => this.toAttendanceResponse(a));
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

    return result.items.map(a => this.toAttendanceResponse(a));
  }

  /**
   * Update attendance record
   * Task 4.7: Includes optimistic locking via version condition
   */
  async updateAttendance(
    date: string,
    studentId: string,
    updateDto: UpdateAttendanceDto,
    context: RequestContext
  ): Promise<AttendanceResponseDto> {
    this.logger.debug(`updateAttendance: entry, studentId=${studentId}, date=${date}, newStatus=${updateDto.status || 'unchanged'}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const attendance = await this.dynamoDBClient.getItem<SchoolAttendance>(
      client,
      context.tenantId,
      EntityKeyBuilder.schoolAttendance(date, studentId)
    );

    if (!attendance) {
      throw new NotFoundException('Attendance record not found');
    }

    // Write authorization: verify student is in user's data scope
    if (attendance.schoolId) {
      const scope = await this.dataScopeService.resolveScope(context.userId, attendance.schoolId, context);
      if (!this.dataScopeService.isStudentInScope(scope, studentId)) {
        throw new ForbiddenException('You do not have access to update attendance for this student');
      }
    }

    const updates: string[] = [];
    const values: Record<string, any> = {};
    const names: Record<string, string> = {};

    if (updateDto.status) {
      updates.push('#status = :status');
      values[':status'] = updateDto.status;
      names['#status'] = 'status';
    }

    if (updateDto.checkInTime !== undefined) {
      updates.push('checkInTime = :checkInTime');
      values[':checkInTime'] = updateDto.checkInTime;
    }

    if (updateDto.checkOutTime !== undefined) {
      updates.push('checkOutTime = :checkOutTime');
      values[':checkOutTime'] = updateDto.checkOutTime;
    }

    // Map DTO field names to entity field names
    if (updateDto.notes !== undefined) {
      updates.push('note = :note');
      values[':note'] = updateDto.notes;  // notes (DTO) -> note (entity)
    }

    if (updateDto.excuseReason !== undefined) {
      updates.push('reason = :reason');
      values[':reason'] = updateDto.excuseReason;  // excuseReason (DTO) -> reason (entity)
    }

    // Task 4.5: Map excuseType from DTO
    if ((updateDto as any).excuseType !== undefined) {
      updates.push('excuseType = :excuseType');
      values[':excuseType'] = (updateDto as any).excuseType;
    }

    if (updates.length === 0) {
      return this.toAttendanceResponse(attendance);
    }

    updates.push('updatedAt = :updatedAt', 'updatedBy = :updatedBy', '#version = #version + :inc');
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;
    values[':inc'] = 1;
    names['#version'] = 'version';

    // Task 4.7: Optimistic locking - check version matches
    const expectedVersion = updateDto.expectedVersion;
    let conditionExpression: string | undefined;
    if (expectedVersion !== undefined) {
      conditionExpression = '#version = :expectedVersion';
      values[':expectedVersion'] = expectedVersion;
    }

    try {
      const updatedAttendance = await this.academicAudit().update<SchoolAttendance>(
        client,
        context,
        attendance.entityKey,
        `SET ${updates.join(', ')}`,
        values,
        conditionExpression,
        names,
        schoolMarkEvent(attendance.schoolId, attendance.entityKey, attendance, {
          status: updateDto.status ?? attendance.status,
          note: updateDto.notes ?? attendance.note,
        }),
      );

      this.logger.log(`Attendance updated: ${studentId} on ${date}`);

      return this.toAttendanceResponse(updatedAttendance);
    } catch (error: any) {
      if (error.name === 'ConditionalCheckFailedException') {
        throw new ConflictException('Record was modified by another user. Please refresh to see their changes.');
      }
      throw error;
    }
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
  ): Promise<DailyAttendanceSummaryDto> {
    this.logger.debug(`getDailyAttendanceSummary: entry, schoolId=${schoolId}, date=${date}, academicYearId=${academicYearId || 'none'}, hasCachedEnrollments=${!!cachedEnrollments}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Query attendance records for this school+date
    // #1665 — every page: a school with over 1,000 records on one date must
    // not lose the later ones.
    const result = {
      items: await this.everyGSIPage<SchoolAttendance>(
        client, 'GSI3', GSIKeyBuilder.attendanceDate(context.tenantId, schoolId, date), 'SCH_ATTEND#',
      ),
    };

    // Row-level security: filter attendance records by user's data scope
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    const scopedAttendance = this.dataScopeService.filterByStudentScope(scope, result.items);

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
        enrolledStudents = enrollmentResult.items.filter(
          e => e.status === 'enrolled' || e.status === 'active',
        );
      } catch (error) {
        this.logger.warn(`Failed to fetch enrollments for totalStudents: ${error}`);
      }
    }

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
      attendanceRate: 0,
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
      attendingWeight += attendanceRateWeight(attendance.status, countingPolicy);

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
        const scopedSec = this.dataScopeService.filterByStudentScope(scope, secRows);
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
    // S4.T5: rate numerator is the policy-weighted attending total (half_day=0.5,
    // excused per excusedTreatment); denominator stays the enrolled count so a
    // partial-day student is "half present" against a full expected day.
    summary.attendanceRate = totalStudents > 0
      ? Math.round((attendingWeight / totalStudents) * 100 * 100) / 100
      : 0;

    // S4.T5: surface recording coverage (recorded ÷ enrolled) in the response —
    // the same denominator the rate uses — so the UI can distinguish a low rate
    // caused by sparse recording from one caused by genuine absence.
    summary.coveragePct = totalStudents > 0
      ? Math.round((scopedAttendance.length / totalStudents) * 100 * 100) / 100
      : 0;

    // S1.T5: structured coverage telemetry (recorded ÷ enrolled) so a metric
    // filter can surface recording sparsity — the root cause of the low rate.
    this.logger.log(formatAttendanceCoverageMetric({
      schoolId,
      date,
      recorded: scopedAttendance.length,
      enrolled: totalStudents,
      attendanceRate: summary.attendanceRate,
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
    // Row-level security: check scope (schoolId is always available here)
    if (schoolId) {
      const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
      if (!(await this.dataScopeService.checkStudentInScope(scope, studentId, context))) {
        // Return empty summary for out-of-scope students (graceful degradation)
        return {
          studentId, studentName, schoolId, academicYearId,
          totalDays: 0, present: 0, absent: 0, late: 0, excused: 0, halfDay: 0,
          attendanceRate: null, dateRange: { start: startDate ?? '', end: endDate ?? '' },
        };
      }
    }

    const attendanceRecords = await this.getStudentAttendance(
      studentId,
      startDate,
      endDate,
      context
    );
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    let present = 0;
    let absent = 0;
    let excused = 0;
    // late/half_day/remote tracked as distinct DATES (overlays): direct SCH_ATTEND
    // rows here, section rows unioned below. present/absent/excused stay day counts.
    const lateDates = new Set<string>();
    const halfDayDates = new Set<string>();
    const remoteDates = new Set<string>();

    for (const record of attendanceRecords) {
      switch (record.status) {
        case 'present':
          present++;
          break;
        case 'absent':
          absent++;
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

    let attending = present + lateDates.size + halfDayDates.size + remoteDates.size;
    let totalDays = attendanceRecords.length;

    // S6 dashboard-truth: union the student's SECTION attendance (post-collapse the
    // daily aggregate is present|excused|absent) so late/half_day reflect the days
    // the student was late/half-day in any section. Bounded + student-scoped (GSI2);
    // degrades to direct-only on failure (never 500s the profile).
    // W1C-2.5 (#1554) — a day with classroom marks and no school-day row counts
    // as a school day, collapsed as the daily_presence derivation does: present
    // when the student attended any classroom, else excused when every miss was
    // excused, else absent.
    try {
      const secRows = await drainStudentSectionAttendance(this.dynamoDBClient, client, context.tenantId, studentId, this.logger);
      const inRange = secRows.filter(r =>
        (!startDate || r.date >= startDate) && (!endDate || r.date <= endDate));
      const sets = granularDateSets(inRange);
      for (const d of sets.late) lateDates.add(d);
      for (const d of sets.halfDay) halfDayDates.add(d);
      for (const d of sets.remote) remoteDates.add(d);
      const markedDays = new Set(attendanceRecords.map(r => r.date));
      const classroomOnly = new Map<string, string[]>();
      for (const r of inRange) {
        if (!markedDays.has(r.date)) classroomOnly.set(r.date, [...(classroomOnly.get(r.date) ?? []), r.status]);
      }
      for (const statuses of classroomOnly.values()) {
        totalDays++;
        if (statuses.some(st => st !== 'absent' && st !== 'excused')) {
          present++;
          attending++;
        } else if (statuses.includes('excused') && !statuses.includes('absent')) excused++;
        else absent++;
      }
    } catch (err) {
      this.logger.warn(`getStudentAttendanceSummary: section overlay read failed for student=${studentId}; using direct-only: ${(err as Error).message}`);
    }

    // Overlays never feed the rate; a range with no marked day has no rate.
    const attendanceRate = totalDays > 0
      ? Math.round((attending / totalDays) * 100 * 100) / 100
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
      dateRange: { start: startDate ?? '', end: endDate ?? '' },
    };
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
    return this.getAttendanceTrend(schoolId, startDate, endDate, context, yearId);
  }

  /**
   * Get attendance trend (daily summaries) over a date range
   * Task 1.7: Parallelized with bounded concurrency (batches of 10)
   */
  async getAttendanceTrend(
    schoolId: string,
    startDate: string,
    endDate: string,
    context: RequestContext,
    academicYearId?: string,
  ): Promise<DailyAttendanceSummaryDto[]> {
    this.logger.debug(`getAttendanceTrend: entry, schoolId=${schoolId}, startDate=${startDate}, endDate=${endDate}, academicYearId=${academicYearId || 'none'}`);
    const dates: string[] = [];
    const current = new Date(startDate);
    const end = new Date(endDate);

    // Collect all dates (max 90)
    let count = 0;
    while (current <= end && count < 90) {
      dates.push(current.toISOString().split('T')[0]);
      current.setDate(current.getDate() + 1);
      count++;
    }

    // Ticket 11: Pre-fetch enrollments once for the entire trend period
    let cachedEnrollments: Enrollment[] | undefined;
    if (academicYearId) {
      try {
        const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
        const enrollmentResult = {
          items: await this.everyGSIPage<Enrollment>(
            client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `ENROLLMENT#${academicYearId}`,
            'entityType = :entityType', { ':entityType': 'ENROLLMENT' },
          ),
        };
        cachedEnrollments = enrollmentResult.items.filter(
          e => e.status === 'enrolled' || e.status === 'active',
        );
      } catch (error) {
        this.logger.warn(`Failed to pre-fetch enrollments for trend: ${error}`);
      }
    }

    // Task 1.7: Process in parallel batches of 10
    const summaries: DailyAttendanceSummaryDto[] = [];
    const BATCH_SIZE = 10;

    for (let i = 0; i < dates.length; i += BATCH_SIZE) {
      const batch = dates.slice(i, i + BATCH_SIZE);
      const batchResults = await Promise.all(
        batch.map(async (dateStr) => {
          try {
            const summary = await this.getDailyAttendanceSummary(schoolId, dateStr, context, academicYearId, cachedEnrollments);
            // Only include days with actual attendance records (filters weekends/holidays/no-data)
            return (summary as any).totalRecorded > 0 ? summary : null;
          } catch (error) {
            this.logger.warn(`Failed to get attendance summary for ${dateStr}: ${error}`);
            return null;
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
   * The school's active enrollments for the year in the caller's scope, every
   * page (no 500 cap), with each student's grade and name.
   */
  private async yearEnrollments(client: DynamoDBDocumentClient, schoolId: string, academicYearId: string, context: RequestContext) {
    if (!academicYearId) return new Map<string, string>();
    const enrollments = await queryEveryPage<Enrollment>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<Enrollment>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), `ENROLLMENT#${academicYearId}#`, 'begins_with',
        undefined, undefined, undefined, limit, true, startKey,
      );
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
    const active = this.dataScopeService.filterByStudentScope(scope, enrollments)
      .filter(e => e.status === 'enrolled' || e.status === 'active');
    const grades = new Map<string, string>();
    for (const e of active) if (!grades.has(e.studentId)) grades.set(e.studentId, e.gradeLevel || 'Unclassified');
    return grades;
  }

  /**
   * School-day records for `studentIds` over the dates, every page of each
   * date. A date that cannot be read makes the result `partial`, never zero.
   */
  private async schoolDayRecords(
    client: DynamoDBDocumentClient, schoolId: string, dates: string[], studentIds: ReadonlySet<string>, context: RequestContext,
  ): Promise<{ byStudent: Map<string, SchoolAttendance[]>; partial: boolean }> {
    const byStudent = new Map<string, SchoolAttendance[]>();
    let partial = false;
    const FETCH_BATCH_SIZE = 10;
    for (let i = 0; i < dates.length; i += FETCH_BATCH_SIZE) {
      const batch = await Promise.all(dates.slice(i, i + FETCH_BATCH_SIZE).map(async (date) => {
        try {
          return await queryEveryPage<SchoolAttendance>(async (startKey, limit) => {
            const page = await this.dynamoDBClient.queryGSI<SchoolAttendance>(
              client, 'GSI3', GSIKeyBuilder.attendanceDate(context.tenantId, schoolId, date), 'SCH_ATTEND#', 'begins_with',
              undefined, undefined, undefined, limit, true, startKey,
            );
            return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
          });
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
      trend: 'improving' | 'declining' | 'stable';
    }>;
    totalAtRiskCount: number;
    hasMore: boolean;
    lastEvaluatedKey?: string;
    partial?: true;
  }> {
    this.logger.debug(`getAttendanceAlerts: entry, schoolId=${schoolId}, academicYearId=${academicYearId}, threshold=${threshold ?? 'policy'}, startDate=${startDate}, endDate=${endDate}`);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [policy, grades] = await Promise.all([
      this.countingPolicy(schoolId, context),
      this.yearEnrollments(client, schoolId, academicYearId, context),
    ]);
    const limit = threshold ?? policy.atRiskThresholdPct;
    if (grades.size === 0) return { alerts: [], totalAtRiskCount: 0, hasMore: false };

    const dates = enumerateDatesUTC(startDate, endDate);
    const { byStudent, partial } = await this.schoolDayRecords(client, schoolId, dates, new Set(grades.keys()), context);

    const breaching: Array<{ studentId: string; attendanceRate: number; totalDays: number; absentDays: number; records: SchoolAttendance[] }> = [];
    for (const studentId of grades.keys()) {
      const recs = byStudent.get(studentId);
      if (!recs || recs.length === 0) continue;
      const stats = weighSchoolDays(recs, policy);
      if (stats.rate < limit) {
        breaching.push({ studentId, attendanceRate: stats.rate, totalDays: recs.length, absentDays: stats.absent, records: recs });
      }
    }
    breaching.sort((a, b) => a.attendanceRate - b.attendanceRate || a.studentId.localeCompare(b.studentId));
    const top = breaching.slice(page.offset, page.offset + page.limit);
    const next = page.offset + top.length;
    const names = await this.resolveStudentNames(client, context.tenantId, top.map(b => b.studentId));
    const alerts = top.map((b) => ({
      studentId: b.studentId,
      studentName: names.get(b.studentId) || 'Unknown Student',
      gradeLevel: grades.get(b.studentId),
      attendanceRate: b.attendanceRate,
      totalDays: b.totalDays,
      absentDays: b.absentDays,
      trend: computeRecentVsBaselineTrend(b.records, endDate, {}, policy),
    }));

    this.logger.debug(`getAttendanceAlerts: days=${dates.length}, breaching=${breaching.length}, returning=${alerts.length}, partial=${partial}`);
    return {
      alerts,
      totalAtRiskCount: breaching.length,
      hasMore: next < breaching.length,
      ...(next < breaching.length && { lastEvaluatedKey: encodeKey({ offset: next }) }),
      ...(partial && { partial: true as const }),
    };
  }

  /**
   * ACAD-1.B10 (#1247.5) — students chronically absent this year: absent on at
   * least the policy's `chronicThresholdPct` of their recorded school days
   * (excused counts per `chronicCountsExcused`). Students with fewer than the
   * minimum recorded days are counted in `tooNewCount`, not listed. Worst first,
   * paged by offset; `total` is every chronic student, not a page.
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
    const [policy, grades, schoolDays] = await Promise.all([
      this.countingPolicy(schoolId, context),
      this.yearEnrollments(client, schoolId, academicYearId, context),
      this.schoolDaysIn(schoolId, academicYearId, startDate, endDate, context),
    ]);
    const dates = enumerateDatesUTC(startDate, endDate);
    const { byStudent, partial } = grades.size
      ? await this.schoolDayRecords(client, schoolId, dates, new Set(grades.keys()), context)
      : { byStudent: new Map<string, SchoolAttendance[]>(), partial: false };

    let tooNewCount = 0;
    const chronic: Array<{ studentId: string; attendanceRate: number; recordedDays: number; absentDays: number }> = [];
    for (const studentId of grades.keys()) {
      const recs = byStudent.get(studentId) ?? [];
      const days = weighSchoolDays(recs, policy, chronicDayWeight);
      const standing = absenceStanding(days.attended, days.recorded, policy, MIN_RECORDED_SCHOOL_DAYS);
      if (standing === 'too_new') tooNewCount++;
      if (standing !== 'chronic') continue;
      chronic.push({
        studentId,
        attendanceRate: days.rate,
        recordedDays: days.recorded,
        absentDays: Math.round((days.recorded - days.attended) * 10) / 10,
      });
    }
    chronic.sort((a, b) => a.attendanceRate - b.attendanceRate || a.studentId.localeCompare(b.studentId));

    const slice = chronic.slice(page.offset, page.offset + page.limit);
    const names = await this.resolveStudentNames(client, context.tenantId, slice.map(c => c.studentId));
    const next = page.offset + slice.length;
    return {
      items: slice.map(c => ({ ...c, studentName: names.get(c.studentId) || 'Unknown Student', gradeLevel: grades.get(c.studentId) })),
      total: chronic.length,
      tooNewCount,
      chronicThresholdPct: policy.chronicThresholdPct,
      minimumRecordedDays: MIN_RECORDED_SCHOOL_DAYS,
      schoolDays,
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
    for (let i = 0; i < dates.length; i += FETCH_BATCH_SIZE) {
      const batch = dates.slice(i, i + FETCH_BATCH_SIZE);
      const batchResults = await Promise.all(
        batch.map(async (date) => {
          try {
            return await queryEveryPage<SchoolAttendance>(async (startKey, pageSize) => {
              const r = await this.dynamoDBClient.queryGSI<SchoolAttendance>(
                client, 'GSI3', GSIKeyBuilder.attendanceDate(context.tenantId, schoolId, date), 'SCH_ATTEND#', 'begins_with',
                undefined, undefined, undefined, pageSize, true, startKey,
              );
              return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
            }, 1000);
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
      { rate: number; series: number[]; trend: 'improving' | 'declining' | 'stable'; totalDays: number; absentDays: number }
    > = {};
    for (const [studentId, recs] of byStudent) {
      if (recs.length === 0) continue;
      trends[studentId] = computeStudentTrendFromRecords(recs, endDate, policy);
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
      for (let i = 0; i < dates.length; i += FETCH_BATCH_SIZE) {
        const batch = dates.slice(i, i + FETCH_BATCH_SIZE);
        const batchResults = await Promise.all(
          batch.map(async (date) => {
            try {
              return await queryEveryPage<SchoolAttendance>(async (startKey, pageSize) => {
                const r = await this.dynamoDBClient.queryGSI<SchoolAttendance>(
                  client, 'GSI3', GSIKeyBuilder.attendanceDate(context.tenantId, schoolId, date), 'SCH_ATTEND#', 'begins_with',
                  undefined, undefined, undefined, pageSize, true, startKey,
                );
                return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
              }, 1000);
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
    for (const [studentId, recs] of byStudent) {
      rates.set(studentId, computeStudentAttendanceRate(studentId, recs, resolved.policy, resolved.mode));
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
    const effectiveDate = trimmedDate || localIsoDate(
      await this.identityClient?.getTenantTimezone?.(context).catch(() => null) ?? null,
    );
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate) ||
      Number.isNaN(Date.parse(`${effectiveDate}T00:00:00Z`))
    ) {
      throw new BadRequestException('date query parameter must be in YYYY-MM-DD format');
    }
    const effectiveAcademicYearId = academicYearId?.trim() || '';

    this.logger.debug(`getAttendanceOverview: entry, schoolId=${schoolId}, academicYearId=${effectiveAcademicYearId || '[none]'}, date=${effectiveDate}`);
    // Check cache first — include tenantId and userId to prevent cross-tenant/cross-role leakage
    const cacheKey = `${context.tenantId}:${context.userId}:${schoolId}:${effectiveDate}:${effectiveAcademicYearId}`;
    const cached = this.overviewCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < OVERVIEW_CACHE_TTL_MS) {
      this.logger.debug(`getAttendanceOverview: cache HIT`);
      return cached.data;
    }
    this.logger.debug(`getAttendanceOverview: cache MISS, computing`);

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
        const [trend, academicYear] = await Promise.all([
          this.getAttendanceTrend(schoolId, thirtyDaysAgoStr, effectiveDate, context, effectiveAcademicYearId || undefined),
          this.identityClient.getCurrentAcademicYear(schoolId, context).catch(() => null),
        ]);

        // Today's card shows the granular late/half_day/remote breakdown, so it
        // needs a section-granular call — the trend entries are computed
        // granular-OFF (the chart only needs the rate), so they can't be reused here.
        const todaySummary = await this.getDailyAttendanceSummary(
          schoolId, effectiveDate, context, effectiveAcademicYearId || undefined, undefined, true,
        );

        // Compute period averages
        const last7 = trend.slice(-7);
        const last30 = trend;

        // Ticket 4: Compute academic year average
        let academicYearAvg = 0;
        try {
          if (academicYear?.startDate) {
            const yearStart = new Date(academicYear.startDate);
            if (yearStart < thirtyDaysAgo) {
              const extendedTrend = await this.getAttendanceTrend(
                schoolId, academicYear.startDate, thirtyDaysAgoStr, context, effectiveAcademicYearId || undefined,
              );
              const allDays = [...extendedTrend, ...trend];
              academicYearAvg = allDays.length > 0
                ? Math.round(allDays.reduce((sum, d) => sum + d.attendanceRate, 0) / allDays.length * 100) / 100
                : 0;
            } else {
              academicYearAvg = last30.length > 0
                ? Math.round(last30.reduce((sum, d) => sum + d.attendanceRate, 0) / last30.length * 100) / 100
                : 0;
            }
          }
        } catch (error) {
          this.logger.warn(`Failed to compute academic year average: ${error}`);
          academicYearAvg = last30.length > 0
            ? Math.round(last30.reduce((sum, d) => sum + d.attendanceRate, 0) / last30.length * 100) / 100
            : 0;
        }

        const periodAverages = {
          last7Days: last7.length > 0
            ? Math.round(last7.reduce((sum, d) => sum + d.attendanceRate, 0) / last7.length * 100) / 100
            : 0,
          last30Days: last30.length > 0
            ? Math.round(last30.reduce((sum, d) => sum + d.attendanceRate, 0) / last30.length * 100) / 100
            : 0,
          academicYear: academicYearAvg,
        };

        return { trend, todaySummary, periodAverages };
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
    const { trend, todaySummary, periodAverages } = trendTrack;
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

    for (const dayData of trend) {
      const dayOfWeek = new Date(dayData.date).getDay();
      const dayName = dayNames[dayOfWeek];
      let group = dayGroups.get(dayName);
      if (!group) {
        group = { rates: [], absents: [] };
        dayGroups.set(dayName, group);
      }
      group.rates.push(dayData.attendanceRate);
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
      atRiskStudents,
      totalAtRiskCount,
      absenceBreakdown,
      dayOfWeekPattern,
      ...dayStatus,
      ...(breakdowns && { breakdowns }),
      ...(effectiveMode && { effectiveMode }),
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
      const [calendar, policy, grades] = await Promise.all([
        this.schoolCalendar.range(schoolId, { academicYearId, from, to }, context),
        this.countingPolicy(schoolId, context),
        this.yearEnrollments(client, schoolId, academicYearId, context),
      ]);
      const dates = calendar.days.filter((d) => d.isInstructionalDay).map((d) => d.date);
      const { byStudent, partial } = await this.schoolDayRecords(client, schoolId, dates, new Set(grades.keys()), context);
      if (partial) return undefined;
      return attendanceBreakdowns([...byStudent.values()].flat(), grades, calendar.days, calendar.schoolWeek, policy);
    } catch (err) {
      this.logger.warn(`overview breakdowns unavailable for ${schoolId}: ${(err as Error).message}`);
      return undefined;
    }
  }

  /** Instructional days of [from, to] on the school calendar; null when the calendar cannot be read. */
  private async schoolDaysIn(schoolId: string, academicYearId: string, from: string, to: string, context: RequestContext): Promise<number | null> {
    if (!this.schoolCalendar) return null;
    try {
      return (await this.schoolCalendar.range(schoolId, { academicYearId, from, to }, context)).instructionalDays;
    } catch (err) {
      this.logger.warn(`chronic report school days unavailable for ${schoolId} ${from}..${to}: ${(err as Error).message}`);
      return null;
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

      const [allSections, dayRecords, schoolWeek] = await Promise.all([
        gsiPages<CourseSection>(
          'GSI1', partition, 'SECTION#',
          sectionFilter,
          sectionValues,
        ),
        gsiPages<SectionAttendance>('GSI3', GSIKeyBuilder.attendanceDate(context.tenantId, schoolId, date), 'SEC_ATTEND#'),
        this.schoolCalendar ? this.schoolCalendar.schoolWeek(schoolId, context.tenantId, context) : Promise.resolve(undefined),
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
          gsiPages<SectionEnrollment>('GSI1', partition, `SEC_ENROLL#${section.sectionId}#`, 'isActive = :isActive', { ':isActive': true }),
        ));
        batch.forEach((section, j) => {
          const roster = new Set(rosters[j].map(e => e.studentId));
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
            ...(schoolWeek && { meetsToday: meetsOn(section, date, schoolWeek, undefined) }),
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
   * Validate that a date is an instructional day for the given school.
   * Uses in-memory cache with 5-minute TTL to reduce cross-service calls.
   * Graceful degradation: if calendar is not configured, attendance is allowed.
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
    const cacheKey = `${schoolId}:${date}`;
    const cached = this.calendarCache.get(cacheKey);

    let calendarDate: CalendarDateResponse | null;

    if (cached && Date.now() - cached.cachedAt < CALENDAR_CACHE_TTL_MS) {
      calendarDate = cached.data;
    } else {
      try {
        calendarDate = await this.identityClient.getCalendarDate(schoolId, date, context);
        this.calendarCache.set(cacheKey, { data: calendarDate, cachedAt: Date.now() });
      } catch (error) {
        // If identity service is down, allow attendance (graceful degradation)
        this.logger.warn(`Calendar validation skipped for ${date}: ${error}`);
        return;
      }
    }

    // If no calendar date configured, allow attendance (calendar may not be set up)
    if (!calendarDate) {
      return;
    }

    // Block attendance on non-instructional days
    if (!calendarDate.isInstructionalDay) {
      const reason = deriveNonInstructionalReason(calendarDate);
      const description = calendarDate.calendarEvents?.[0]?.description;
      throw new BadRequestException({
        message:
          `Attendance cannot be recorded on a non-instructional day ` +
          `(${date}: ${description || reason}).`,
        errorCode: 'DATE_NOT_INSTRUCTIONAL',
        details: {
          date,
          reason,
          description,
        },
      });
    }
  }

  private everyGSIPage<T>(
    client: DynamoDBDocumentClient, index: string, pk: string, skPrefix: string,
    filter?: string, values?: Record<string, unknown>,
  ): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.dynamoDBClient.queryGSI<T>(client, index, pk, skPrefix, 'begins_with', filter, values, undefined, limit, true, startKey);
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }

  /**
   * Convert Attendance entity to response DTO using mapper
   */
  private toAttendanceResponse(attendance: SchoolAttendance): AttendanceResponseDto {
    return attendanceEntityToDto(attendance);
  }
}

type SchoolMark = { status?: string; note?: string };

/** ACAD-10.B01 — the audit event of a school attendance mark recorded or corrected (status and note). */
function schoolMarkEvent(schoolId: string, entityKey: string, before: SchoolMark | undefined, after: SchoolMark): AcademicAuditEvent {
  const fields = (m: SchoolMark) => ({ status: m.status ?? null, note: m.note ?? null });
  return {
    schoolId,
    action: before ? 'SCHOOL_ATTENDANCE_UPDATED' : 'SCHOOL_ATTENDANCE_RECORDED',
    target: { type: 'StudentSchoolAttendanceEvent', id: entityKey },
    ...(before && { before: fields(before) }),
    after: fields(after),
  };
}
