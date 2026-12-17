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
import { HttpClientService } from '@app/http-client';
import { AttendanceService } from '../attendance/attendance.service';
import { addDaysUTC } from '../common/school-calendar';
import { isEnrolled, readYearEnrollments, summariseEnrollments } from '../enrollment/enrollment-counts';
import { currentStaff } from '../sections/section-staff';
import type { Student } from '../common/entities/student.entity';
import {
  EntityKeyBuilder,
  GSIKeyBuilder,
  RequestContext,
} from '../common/entities/base.entity';
import { CourseSection } from '../common/entities/course.entity';
import type { DailyAttendanceSummaryDto } from '@aibrains/shared-types';
import {
  SETUP_STEPS,
  DashboardReadiness,
  DashboardSetup,
  SetupStepKey,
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
const STAFF_PAGE = 100;
const STAFF_PAGES = 20;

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
    private readonly http?: HttpClientService,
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
    if (includes.has('trend') || includes.has('alerts')) await this.assertAttendanceView(schoolId, context);
    if ((includes.has('setup') || includes.has('readiness')) && (await this.scopeCacheKey(schoolId, context)) !== 'school') {
      throw new ForbiddenException('The setup steps and readiness counts are for school-wide staff');
    }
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
      includes.has('trend') || includes.has('setup') ? this.attendanceTrend(schoolId, windowEnd, context) : undefined,
      includes.has('alerts') ? this.alertCount(schoolId, academicYearId, windowEnd, context) : undefined,
    ]);

    const result: DashboardOverviewDto = {
      schoolId,
      academicYearId,
      date,
      enrollment: enrollmentData,
      activeSectionsCount: sectionsData,
      attendance: attendanceData,
      ...(includes.has('trend') && attendanceTrend && { attendanceTrend }),
      ...(alertCount !== undefined && { alertCount }),
      ...(includes.has('setup') && {
        setup: await this.setup(schoolId, enrollmentData.totalEnrolled, sectionsData, attendanceData, attendanceTrend, context),
      }),
      ...(includes.has('readiness') && { readiness: await this.readiness(client, schoolId, academicYearId, context) }),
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
    return localIsoDate(await Promise.resolve(this.identityClient?.getTenantTimezone?.(context)).catch(() => null) ?? null);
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
  // First-day setup steps (include=setup, #1859)
  // --------------------------------------------------------------------------

  /**
   * Each step a new school takes before its first day, read from what the
   * school already has. A read that fails or stops early leaves its step
   * null (unknown), never false. Students and sections are the current
   * year's own figures; attendance counts any saved in the last 30 days.
   */
  private async setup(
    schoolId: string,
    totalEnrolled: number,
    activeSections: number,
    today: DashboardAttendanceSummary | null,
    trend: DailyAttendanceSummaryDto[] | undefined,
    context: RequestContext,
  ): Promise<DashboardSetup> {
    const [school, year, staff] = await Promise.all([
      this.identityClient?.getSchool(schoolId, context).catch(() => null) ?? null,
      this.identityClient?.getAcademicYears(schoolId, context)
        .then((years) => years?.find((y) => y.isCurrent) ?? false)
        .catch(() => null) ?? null,
      this.teachersAdded(schoolId, context),
    ]);
    const attendance = (today?.totalRecorded ?? 0) > 0 ? true : trend ? trend.some((d) => recordedOn(d) > 0) : null;
    const fees = year === null ? null : year === false ? false : await this.feesSet(schoolId, year.name, context);
    const done: Record<SetupStepKey, boolean | null> = {
      schoolProfile: school ? !!(school.name && school.address && (school.phone || school.contactInfo?.primaryPhone)) : null,
      gradeLevels: school ? (school.enabledGradeLevels?.length ?? 0) > 0 : null,
      academicYear: year === null ? null : year !== false,
      sections: activeSections > 0,
      staff,
      students: totalEnrolled > 0,
      fees,
      attendance,
    };
    const steps = SETUP_STEPS.map((key) => ({ key, done: done[key] }));
    const doneCount = steps.filter((s) => s.done === true).length;
    return { steps, doneCount, complete: doneCount === steps.length };
  }

  /** #1892: students with no guardian and teachers with no classes, for the year. */
  private async readiness(client: any, schoolId: string, academicYearId: string, context: RequestContext): Promise<DashboardReadiness> {
    if (!academicYearId) return { studentsWithoutGuardian: null, teachersWithoutClasses: null };
    const [studentsWithoutGuardian, teachersWithoutClasses] = await Promise.all([
      this.studentsWithoutGuardian(client, schoolId, academicYearId, context).catch((error: Error) => {
        this.logger.warn(`dashboard readiness: guardians unavailable for ${schoolId}: ${error.message}`);
        return null;
      }),
      this.teachersWithoutClasses(client, schoolId, academicYearId, context).catch((error: Error) => {
        this.logger.warn(`dashboard readiness: teachers unavailable for ${schoolId}: ${error.message}`);
        return null;
      }),
    ]);
    return { studentsWithoutGuardian, teachersWithoutClasses };
  }

  private async studentsWithoutGuardian(client: any, schoolId: string, academicYearId: string, context: RequestContext): Promise<number> {
    const enrollments = await readYearEnrollments(this.dynamoDBClient, client, context.tenantId, schoolId, academicYearId);
    const ids = [...new Set(enrollments.filter((e) => isEnrolled(e.status)).map((e) => e.studentId))];
    const students = await this.dynamoDBClient.batchGetItems<Pick<Student, 'studentId' | 'guardians'>>(
      client, ids.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(id) })),
    );
    return students.filter((s) => !(s.guardians?.length)).length;
  }

  /** Active teachers at the school on the staff of no open classroom of the year. */
  private async teachersWithoutClasses(client: any, schoolId: string, academicYearId: string, context: RequestContext): Promise<number> {
    const teaching = new Set<string>();
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.dynamoDBClient.queryGSI<CourseSection>(
        client, 'GSI1', GSIKeyBuilder.schoolScope(context.tenantId, schoolId), 'SECTION#', 'begins_with',
        'attribute_exists(courseId) AND academicYearId = :academicYearId', { ':academicYearId': academicYearId },
        undefined, 1000, true, startKey,
      );
      for (const s of page.items) {
        if (s.isActive === false || (s.isActive as unknown) === 'false' || s.status === 'closed') continue;
        for (const m of currentStaff(s)) teaching.add(m.staffId);
      }
      startKey = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString()) : undefined;
    } while (startKey);

    let idle = 0;
    let cursor: string | undefined;
    for (let page = 0; page < STAFF_PAGES; page++) {
      const res = await this.identityClient!.getSchoolStaff(schoolId, context, { role: 'Teacher', limit: STAFF_PAGE, ...(cursor && { cursor }) });
      if (!Array.isArray(res?.items)) throw new Error('staff list unreadable');
      idle += res.items.filter((t) => (t.employmentStatus ?? 'active') === 'active' && !teaching.has(t.staffId)).length;
      cursor = res.hasMore ? res.lastEvaluatedKey : undefined;
      if (!cursor) return idle;
    }
    throw new Error('staff list longer than the read budget');
  }

  /** At least one teacher at the school; an empty page with more to read is unknown. */
  private async teachersAdded(schoolId: string, context: RequestContext): Promise<boolean | null> {
    try {
      const page = await this.identityClient?.getSchoolStaff(schoolId, context, { role: 'Teacher', limit: 50 });
      if (!page || !Array.isArray(page.items)) return null;
      if (page.items.length > 0) return true;
      return page.hasMore ? null : false;
    } catch (error) {
      this.logger.warn(`dashboard setup: staff unavailable for ${schoolId}: ${(error as Error).message}`);
      return null;
    }
  }

  /** Any fee for the year in finance, asked with the caller's own token; any failure is unknown. */
  private async feesSet(schoolId: string, yearName: string, context: RequestContext): Promise<boolean | null> {
    if (!this.http) return null;
    const base = `${process.env.FINANCE_SERVICE_URL || 'http://finance-api.default.sc:3010'}/finance/schools/${encodeURIComponent(schoolId)}`;
    const ctx = { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role };
    try {
      const res = await this.http.get<{ items?: unknown[]; hasMore?: boolean }>(
        `${base}/fee-structures?academicYear=${encodeURIComponent(yearName)}&limit=50`, {}, ctx,
      );
      if (!Array.isArray(res.data?.items)) return null;
      if (res.data.items.length > 0) return true;
      return res.data.hasMore ? null : false;
    } catch (error) {
      this.logger.warn(`dashboard setup: fees unavailable for ${schoolId}: ${(error as Error).message}`);
      return null;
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
      return summariseEnrollments(await readYearEnrollments(this.dynamoDBClient, client, context.tenantId, schoolId, academicYearId), new Date(), undefined,
        await Promise.resolve(this.identityClient?.getTenantTimezone?.(context)).catch(() => null) ?? null);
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
  // Today's attendance: the attendance service's daily figure (#1796), never a recount
  // --------------------------------------------------------------------------

  private async queryAttendanceSummary(
    _client: unknown,
    context: RequestContext,
    schoolId: string,
    date: string,
    academicYearId: string,
  ): Promise<DashboardAttendanceSummary | null> {
    if (!this.attendanceService) return null;
    try {
      const day = await this.attendanceService.getDailyAttendanceSummary(schoolId, date, context, academicYearId || undefined, undefined, true);
      return {
        date,
        totalStudents: day.totalStudents,
        totalRecorded: day.totalRecorded ?? 0,
        present: day.present,
        absent: day.absent,
        late: day.late,
        excused: day.excused,
        halfDay: day.halfDay,
        remote: day.remote ?? 0,
        attendanceRate: day.attendanceRate,
        ...(day.coveragePct !== undefined && { coveragePct: day.coveragePct }),
        ...(day.unknownStatusRecords && { unknownStatusRecords: day.unknownStatusRecords }),
      };
    } catch (error) {
      this.logger.error(
        `Attendance summary failed for school=${schoolId} date=${date}`,
        error instanceof Error ? error.stack : String(error),
      );
      return null;
    }
  }
}

/** Students marked on a day of the trend. */
function recordedOn(d: DailyAttendanceSummaryDto): number {
  return d.totalRecorded ?? d.present + d.absent + d.late + d.excused + d.halfDay + (d.remote ?? 0);
}
