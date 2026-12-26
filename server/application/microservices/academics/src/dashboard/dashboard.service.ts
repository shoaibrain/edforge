/**
 * Dashboard Service
 *
 * Aggregates enrollment summary, active sections count, and
 * today's attendance into a single response with in-memory caching.
 *
 * Cache key includes tenantId for multi-tenant safety.
 * TTL: 60 seconds (matches attendance overview pattern).
 */

import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, localIsoDate, asked } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { HttpClientService } from '@app/http-client';
import { AttendanceService } from '../attendance/attendance.service';
import { addDaysUTC } from '../common/school-calendar';
import { MarksLeftService } from './marks-left.service';
import { readYearEnrollments, summariseEnrollments } from '../enrollment/enrollment-counts';
import type { Enrollment } from '../common/entities/enrollment.entity';
import { countHouseholds, enrolledStudentIds, readHouseholdLinks } from './family-count';
import {
  GSIKeyBuilder,
  RequestContext,
} from '../common/entities/base.entity';
import { CourseSection } from '../common/entities/course.entity';
import type { DailyAttendanceSummaryDto } from '@aibrains/shared-types';
import {
  SETUP_STEPS,
  DashboardSetup,
  SetupStepKey,
  DashboardOverviewDto,
  DashboardEnrollmentSummary,
  DashboardAttendanceSummary,
  DashboardInclude,
  DashboardMarksLeft,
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
/** include=families (#2404): the school's leaders and accountant; office staff, counselors and nurses see no school figures (#2393). */
const FAMILY_COUNT_ROLES = new Set(['TenantAdmin', 'Principal', 'VicePrincipal', 'Accountant']);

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
    @Optional() private readonly marksLeftService?: MarksLeftService,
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
    if (includes.has('marksLeft')) {
      if (!(await academicFlagOn('acadClassroomMarksLeft', context.tenantId))) {
        throw new NotFoundException({ code: 'CLASSROOM_MARKS_LEFT_DISABLED', message: 'Marks left per classroom is not turned on for this tenant', meta: { flag: 'acadClassroomMarksLeft' } });
      }
      await this.assertView('exams', schoolId, context);
    }
    if (includes.has('trend') || includes.has('alerts')) await this.assertView('attendance', schoolId, context);
    if (includes.has('setup') && (await this.scopeCacheKey(schoolId, context)) !== 'school') {
      throw new ForbiddenException('The setup steps are for school-wide staff');
    }
    if (includes.has('families')) {
      if (!(await academicFlagOn('acadFamilyCount', context.tenantId))) {
        throw new NotFoundException({ code: 'FAMILY_COUNT_DISABLED', message: 'The family count is not turned on for this tenant', meta: { flag: 'acadFamilyCount' } });
      }
      if (!(await this.mayCountFamilies(schoolId, context))) {
        throw new ForbiddenException({ code: 'FAMILY_COUNT_NOT_ALLOWED', message: 'The family count is for the school\'s leaders and accountant' });
      }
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

    const windowEnd = includes.has('trend') || includes.has('alerts') || includes.has('families') ? await this.windowEnd(date, context) : date;
    const yearEnrollments = academicYearId
      ? readYearEnrollments(this.dynamoDBClient, client, context.tenantId, schoolId, academicYearId)
      : Promise.resolve<Enrollment[]>([]);
    const [enrollmentData, sectionsData, attendanceData, attendanceTrend, alertCount, marksLeft, familyCount] = await Promise.all([
      this.queryEnrollmentSummary(yearEnrollments, context, schoolId, academicYearId),
      this.queryActiveSectionsCount(client, context, schoolId, academicYearId),
      this.queryAttendanceSummary(client, context, schoolId, date, academicYearId),
      includes.has('trend') || includes.has('setup') ? this.attendanceTrend(schoolId, windowEnd, context) : undefined,
      includes.has('alerts') ? this.alertCount(schoolId, academicYearId, windowEnd, context) : undefined,
      includes.has('marksLeft') ? this.marksLeft(client, schoolId, academicYearId, context) : undefined,
      includes.has('families') ? this.familyCount(client, yearEnrollments, schoolId, windowEnd, context) : undefined,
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
      ...(marksLeft && { marksLeft }),
      ...(familyCount !== undefined && { familyCount }),
      ...(includes.has('setup') && {
        setup: await this.setup(schoolId, enrollmentData.totalEnrolled, sectionsData, attendanceData, attendanceTrend, context),
      }),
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

  /** `<resource>:view`, as the matching route requires; TenantAdmin bypasses, as in PermissionGuard. */
  private async assertView(resource: 'attendance' | 'exams', schoolId: string, context: RequestContext): Promise<void> {
    if (context.role === 'TenantAdmin') return;
    const httpContext = { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role };
    const decision = asked(await this.identityClient?.checkPermission(context.userId, resource, 'view', schoolId, httpContext));
    if (!decision?.allowed) throw new ForbiddenException(`Permission denied: ${resource}:view`);
  }

  private async marksLeft(client: DynamoDBDocumentClient, schoolId: string, academicYearId: string, context: RequestContext): Promise<DashboardMarksLeft | undefined> {
    if (!this.marksLeftService || !academicYearId) return undefined;
    try {
      const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
      return await this.marksLeftService.marksLeft(client, context, schoolId, academicYearId, scope);
    } catch (error) {
      this.logger.warn(`dashboard marks left unavailable for ${schoolId}: ${(error as Error).message}`);
      return undefined;
    }
  }

  private async mayCountFamilies(schoolId: string, context: RequestContext): Promise<boolean> {
    if (context.role === 'TenantAdmin') return true;
    try {
      const scope = await this.dataScopeService.resolveScope(context.userId, schoolId, context);
      return scope.type === 'school' && FAMILY_COUNT_ROLES.has(scope.role ?? '');
    } catch {
      return false;
    }
  }

  /** include=families (#2404): households with a child enrolled on `asOf`; left out when a read fails. */
  private async familyCount(
    client: DynamoDBDocumentClient,
    yearEnrollments: Promise<Enrollment[]>,
    schoolId: string,
    asOf: string,
    context: RequestContext,
  ): Promise<number | undefined> {
    try {
      const [enrollments, links] = await Promise.all([
        yearEnrollments,
        readHouseholdLinks(this.dynamoDBClient, client, context.tenantId, schoolId),
      ]);
      return countHouseholds(enrolledStudentIds(enrollments, asOf), links.associations, links.members, links.activeFamilyIds);
    } catch (error) {
      this.logger.warn(`dashboard family count unavailable for ${schoolId}: ${(error as Error).message}`);
      return undefined;
    }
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

  /** At least one teacher at the school; an empty page with more to read is unknown. */
  private async teachersAdded(schoolId: string, context: RequestContext): Promise<boolean | null> {
    try {
      const page = await this.identityClient?.getSchoolStaff(schoolId, context, { role: 'teacher', limit: 50 });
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
        `${base}/fee-structures?academicYear=${encodeURIComponent(yearName)}&isActive=true&limit=50`, {}, ctx,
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
    yearEnrollments: Promise<Enrollment[]>,
    context: RequestContext,
    schoolId: string,
    academicYearId: string,
  ): Promise<DashboardEnrollmentSummary> {
    try {
      if (!academicYearId) return summariseEnrollments([]);
      return summariseEnrollments(await yearEnrollments, new Date(), undefined,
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
