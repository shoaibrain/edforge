/**
 * Dashboard Service
 *
 * Aggregates enrollment summary, active sections count, and
 * today's attendance into a single response with in-memory caching.
 *
 * Cache key includes tenantId for multi-tenant safety.
 * TTL: 60 seconds (matches attendance overview pattern).
 */

import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { localIsoDate } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { AttendanceService } from '../attendance/attendance.service';
import { addDaysUTC } from '../common/school-calendar';
import { isEnrolled, readYearEnrollments, summariseEnrollments } from '../enrollment/enrollment-counts';
import {
  GSIKeyBuilder,
  RequestContext,
} from '../common/entities/base.entity';
import { CourseSection } from '../common/entities/course.entity';
import { SchoolAttendance } from '../common/entities/school-attendance.entity';
import { drainSectionAttendanceForDate, granularStudentSets } from '../common/services/section-attendance-granular.util';
import { attendanceRateWeight, PLATFORM_ATTENDANCE_COUNTING_POLICY } from '@aibrains/shared-types';
import {
  DashboardOverviewDto,
  DashboardEnrollmentSummary,
  DashboardAttendanceSummary,
  DashboardInclude,
} from './dashboard.dto';

// ============================================================================
// CACHE
// ============================================================================

const CACHE_TTL_MS = 60 * 1000; // 60 seconds

interface CacheEntry {
  data: DashboardOverviewDto;
  cachedAt: number;
}

/** In-memory cache keyed by tenantId:schoolId:academicYearId:date */
const overviewCache = new Map<string, CacheEntry>();

function getCacheKey(
  tenantId: string,
  schoolId: string,
  academicYearId: string,
  date: string,
  scopeKey: string,
  includes: ReadonlySet<DashboardInclude>,
): string {
  return `${tenantId}:${schoolId}:${academicYearId}:${date}:${scopeKey}:${[...includes].sort().join(',')}`;
}

const TREND_WINDOW_DAYS = 30;
const ALERTS_WINDOW_DAYS = 90;

// ============================================================================
// SERVICE
// ============================================================================

@Injectable()
export class DashboardService {
  private readonly logger = new Logger(DashboardService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly dataScopeService: DataScopeService,
    private readonly identityClient?: IdentityClientService,
    private readonly attendanceService?: AttendanceService,
  ) {}

  /** CORE-12.B01 — the school's current academic year, when the caller names none. */
  private async currentYearId(schoolId: string, context: RequestContext): Promise<string | undefined> {
    try {
      const years = await this.identityClient?.getAcademicYears(schoolId, context);
      return years?.find((y) => y.isCurrent)?.yearId;
    } catch (error) {
      this.logger.warn({ action: 'dashboard.current_year_unavailable', error: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  private async scopeCacheKey(schoolId: string, context: RequestContext): Promise<string> {
    if (context.role === 'TenantAdmin') return 'school';
    try {
      const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
      return scope.type === 'school' ? 'school' : `user:${context.userId}`;
    } catch {
      return `user:${context.userId}`;
    }
  }

  async getOverview(
    schoolId: string,
    requestedYearId: string | undefined,
    date: string,
    context: RequestContext,
    includes: ReadonlySet<DashboardInclude> = new Set(),
  ): Promise<DashboardOverviewDto> {
    if (includes.size) await this.assertAttendanceView(schoolId, context);
    const academicYearId = requestedYearId || (await this.currentYearId(schoolId, context)) || '';
    this.logger.debug(`getOverview: entry, schoolId=${schoolId}, academicYearId=${academicYearId}, date=${date}`);
    // The overview is computed within the caller's data scope (a Teacher's
    // sections), so a school-wide key served one caller's figures to another
    // (CORE-2.B09). School-scope callers share an entry; anyone narrower gets
    // their own.
    const cacheKey = getCacheKey(
      context.tenantId,
      schoolId,
      academicYearId,
      date,
      await this.scopeCacheKey(schoolId, context),
      includes,
    );

    // Check cache
    const cached = overviewCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
      this.logger.debug(`getOverview: cache HIT for key=${cacheKey}`);
      return { ...cached.data, _cached: true };
    }
    this.logger.debug(`getOverview: cache MISS for key=${cacheKey}, running parallel sub-queries`);

    const client = await this.dynamoDBClient.getClient(
      context.tenantId,
      context.jwtToken,
    );

    const windowEnd = includes.size ? await this.windowEnd(date, context) : date;
    const [enrollmentData, sectionsData, attendanceData, attendanceTrend, alertCount] = await Promise.all([
      this.queryEnrollmentSummary(client, context, schoolId, academicYearId),
      this.queryActiveSectionsCount(client, context, schoolId, academicYearId),
      this.queryAttendanceSummary(client, context, schoolId, date, academicYearId),
      includes.has('trend') ? this.attendanceTrend(schoolId, windowEnd, context) : undefined,
      includes.has('alerts') ? this.alertCount(schoolId, academicYearId, windowEnd, context) : undefined,
    ]);

    const result: DashboardOverviewDto = {
      schoolId,
      academicYearId,
      date,
      enrollment: enrollmentData,
      activeSectionsCount: sectionsData,
      attendance: attendanceData,
      ...(attendanceTrend && { attendanceTrend }),
      ...(alertCount !== undefined && { alertCount }),
      _cached: false,
    };

    // Store in cache
    overviewCache.set(cacheKey, { data: result, cachedAt: Date.now() });

    this.logger.debug(`getOverview: completed, totalEnrolled=${enrollmentData.totalEnrolled}, activeSections=${sectionsData}, attendanceRecorded=${attendanceData?.totalRecorded ?? 0}`);
    return result;
  }

  // --------------------------------------------------------------------------
  // Opt-in attendance trend and at-risk count (the Home reads, folded in)
  // --------------------------------------------------------------------------

  /** attendance:view, as the trend and alerts routes require; TenantAdmin bypasses, as in PermissionGuard. */
  private async assertAttendanceView(schoolId: string, context: RequestContext): Promise<void> {
    if (context.role === 'TenantAdmin') return;
    const httpContext = { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role };
    const decision = await this.identityClient?.checkPermission(context.userId, 'attendance', 'view', schoolId, httpContext);
    if (!decision?.allowed) throw new ForbiddenException('Permission denied: attendance:view');
  }

  private async windowEnd(date: string, context: RequestContext): Promise<string> {
    if (date) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        throw new BadRequestException({ code: 'INVALID_DATE', message: 'date must be YYYY-MM-DD', meta: { fields: ['date'] } });
      }
      return date;
    }
    return localIsoDate(await this.identityClient?.getTenantTimezone(context).catch(() => null) ?? null);
  }

  private async attendanceTrend(schoolId: string, end: string, context: RequestContext) {
    try {
      return await this.attendanceService?.getAttendanceTrend(schoolId, addDaysUTC(end, -TREND_WINDOW_DAYS), end, context);
    } catch (error) {
      this.logger.warn(`dashboard attendance trend unavailable for ${schoolId}: ${(error as Error).message}`);
      return undefined;
    }
  }

  private async alertCount(schoolId: string, academicYearId: string, end: string, context: RequestContext): Promise<number | undefined> {
    try {
      const alerts = await this.attendanceService?.getAttendanceAlerts(
        schoolId, academicYearId, undefined, addDaysUTC(end, -ALERTS_WINDOW_DAYS), end, context, { limit: 1, offset: 0 },
      );
      if (!alerts) return undefined;
      if (alerts.partial) {
        this.logger.warn(`dashboard alert count partial for ${schoolId}; left out`);
        return undefined;
      }
      return alerts.totalAtRiskCount;
    } catch (error) {
      this.logger.warn(`dashboard alert count unavailable for ${schoolId}: ${(error as Error).message}`);
      return undefined;
    }
  }

  // --------------------------------------------------------------------------
  // Enrollment summary and active sections (CORE-12.B01: one definition each)
  // --------------------------------------------------------------------------

  private async queryEnrollmentSummary(
    client: any,
    context: RequestContext,
    schoolId: string,
    academicYearId: string,
  ): Promise<DashboardEnrollmentSummary> {
    try {
      if (!academicYearId) return summariseEnrollments([]);
      return summariseEnrollments(await readYearEnrollments(this.dynamoDBClient, client, context.tenantId, schoolId, academicYearId));
    } catch (error) {
      this.logger.error(
        `Enrollment summary failed for school=${schoolId} year=${academicYearId}`,
        error instanceof Error ? error.stack : String(error),
      );
      return summariseEnrollments([]);
    }
  }

  /**
   * Active sections of the academic year, counted as the classrooms list
   * counts them: a course is set (legacy homeroom rows have none), the
   * section is active, and it belongs to the year. Every page is read; a
   * Teacher counts only their own sections.
   */
  private async queryActiveSectionsCount(
    client: any,
    context: RequestContext,
    schoolId: string,
    academicYearId: string,
  ): Promise<number> {
    try {
      if (!academicYearId) return 0;
      const sections: CourseSection[] = [];
      let startKey: Record<string, unknown> | undefined;
      do {
        const page = await this.dynamoDBClient.queryGSI<CourseSection>(
          client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), 'SECTION#', 'begins_with',
          'attribute_exists(courseId) AND academicYearId = :academicYearId', { ':academicYearId': academicYearId },
          undefined, 1000, true, startKey,
        );
        sections.push(...page.items);
        startKey = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString()) : undefined;
      } while (startKey);
      // isActive is stored as a boolean, or as the string 'true' on older rows.
      const active = sections.filter((s) => s.isActive === true || (s.isActive as unknown) === 'true');

      const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
      if (scope.type === 'section') {
        return active.filter((s) => this.dataScopeService.isSectionInScope(scope, s.sectionId)).length;
      }
      return active.length;
    } catch (error) {
      this.logger.error(
        `Sections count failed for school=${schoolId}`,
        error instanceof Error ? error.stack : String(error),
      );
      return 0;
    }
  }

  // --------------------------------------------------------------------------
  // Today's Attendance Summary (mirrors AttendanceService.getDailyAttendanceSummary)
  // --------------------------------------------------------------------------

  private async queryAttendanceSummary(
    client: any,
    context: RequestContext,
    schoolId: string,
    date: string,
    academicYearId: string,
  ): Promise<DashboardAttendanceSummary | null> {
    try {
      this.logger.debug(`queryAttendanceSummary: querying attendance for schoolId=${schoolId}, date=${date}`);
      // Query attendance records for this school+date via GSI3
      const result = await this.dynamoDBClient.queryGSI<SchoolAttendance>(
        client,
        'GSI3',
        GSIKeyBuilder.attendanceDate(context.tenantId, schoolId, date),
        'SCH_ATTEND#',
        'begins_with',
        undefined,
        undefined,
        undefined,
        1000,
      );

      // Row-level security
      const scope = await this.dataScopeService.resolveScope(
        context.userId,
        schoolId,
        context,
      );
      const scopedAttendance = this.dataScopeService.filterByStudentScope(
        scope,
        result.items,
      );

      // Get enrollment count for totalStudents denominator
      let totalStudents = scopedAttendance.length;
      try {
        const enrolled = academicYearId
          ? (await readYearEnrollments(this.dynamoDBClient, client, context.tenantId, schoolId, academicYearId)).filter((e) => isEnrolled(e.status))
          : [];
        const scopedEnrollments = this.dataScopeService.filterByStudentScope(scope, enrolled);
        if (scopedEnrollments.length > 0) {
          totalStudents = scopedEnrollments.length;
        }
      } catch {
        // Fall back to attendance record count
      }

      const summary: DashboardAttendanceSummary = {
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

      // present/absent/excused are the exclusive daily partition; late/half_day/
      // remote are distinct-student overlays (direct rows here, section rows
      // unioned below) — see section-attendance-granular.util.
      const lateStudents = new Set<string>();
      const halfDayStudents = new Set<string>();
      const remoteStudents = new Set<string>();
      for (const record of scopedAttendance) {
        const status = (record.status || '').toLowerCase();
        if (status === 'present') summary.present++;
        else if (status === 'absent') summary.absent++;
        else if (status === 'late' || status === 'tardy') lateStudents.add(record.studentId);
        else if (status === 'excused') summary.excused++;
        else if (status === 'half_day' || status === 'half-day') halfDayStudents.add(record.studentId);
        else if (status === 'remote') remoteStudents.add(record.studentId);
        else summary.present++; // Default unknown to present
      }

      // Rate via the shared attendanceRateWeight (excused→0, half_day→0.5) over the
      // SCH_ATTEND records, so the home dashboard matches the attendance-overview
      // rate EXACTLY (it previously used a divergent present+late+remote+excused
      // formula). Computed from the records, so the section overlays never feed it.
      const attendingWeight = scopedAttendance.reduce(
        (w, r) => w + attendanceRateWeight(r.status, PLATFORM_ATTENDANCE_COUNTING_POLICY),
        0,
      );
      summary.attendanceRate =
        totalStudents > 0
          ? Math.round((attendingWeight / totalStudents) * 10000) / 100
          : 0;

      // S6 dashboard-truth: union the section layer's granular statuses into the
      // display overlays (post-collapse the daily aggregate is present|excused|absent).
      // Bounded read; degrades to direct-only on failure.
      try {
        const secRows = await drainSectionAttendanceForDate(this.dynamoDBClient, client, context.tenantId, schoolId, date, this.logger);
        const sets = granularStudentSets(this.dataScopeService.filterByStudentScope(scope, secRows));
        for (const id of sets.late) lateStudents.add(id);
        for (const id of sets.halfDay) halfDayStudents.add(id);
        for (const id of sets.remote) remoteStudents.add(id);
      } catch (err) {
        this.logger.warn(`queryAttendanceSummary: section-granular overlay read failed for ${schoolId} ${date}; using direct-only: ${(err as Error).message}`);
      }
      summary.late = lateStudents.size;
      summary.halfDay = halfDayStudents.size;
      summary.remote = remoteStudents.size;

      this.logger.debug(`queryAttendanceSummary: totalStudents=${totalStudents}, totalRecorded=${scopedAttendance.length}, attendanceRate=${summary.attendanceRate}%`);
      return summary;
    } catch (error) {
      this.logger.error(
        `Attendance summary failed for school=${schoolId} date=${date}`,
        error instanceof Error ? error.stack : String(error),
      );
      return null;
    }
  }
}
