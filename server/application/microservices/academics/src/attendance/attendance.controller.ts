/**
 * Attendance Controller - Attendance tracking endpoints
 */

import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  Query,
  UseGuards,
  UseInterceptors,
  Req,
  Logger,
  BadRequestException,
  GoneException,
} from '@nestjs/common';
import { Request } from 'express';
import { decodeOffset } from '@app/common-utils';
import { AttendanceService } from './attendance.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { CacheTTL } from '../common/decorators/cache-ttl.decorator';
import { CacheHeaderInterceptor } from '../common/interceptors/cache-header.interceptor';
import {
  resolveSchoolDaySchema,
  AttendanceResponseDto,
  AttendanceAlertsResponseDto,
  ChronicAbsenceResponseDto,
  DailyAttendanceSummaryDto,
  AttendanceBacklogResponseDto,
  StudentAttendanceSummaryDto,
  AttendancePolicyResponseDto,
  PresenceLockResponseDto,
  IemisAttendanceExportResponseDto,
  SchoolCalendarResponseDto,
  SchoolCalendarUpcomingResponseDto,
  schoolCalendarIncludeSchema,
  MonthlyAttendanceReportResponseDto,
  MonthlyReportDownloadsResponseDto,
  monthlyReportFormatSchema,
  yearMonthSchema,
} from '@aibrains/shared-types';
import { RequestContext } from '../common/entities';
import { AttendancePolicyResolverService } from './attendance-policy-resolver.service';
import { SchoolCalendarService } from '../common/services/school-calendar.service';
import { StudentDayService } from './student-day.service';
import { MonthlyReportService } from './monthly-report.service';
import type { FollowUpsResponse } from './follow-ups';

export const DIRECT_WRITE_REPLACEMENT = '/academics/section-attendance';

function directWriteRetired(): GoneException {
  return new GoneException({
    code: 'ATTENDANCE_DIRECT_WRITE_RETIRED',
    message: 'Record attendance through section roll call; the school day is derived from it.',
    meta: { use: DIRECT_WRITE_REPLACEMENT },
  });
}

// Type alias for list responses
interface AttendanceListResponseDto {
  items: AttendanceResponseDto[];
  lastEvaluatedKey?: string;
  hasMore: boolean;
}

@Controller('academics/attendance')
@UseGuards(JwtAuthGuard)
export class AttendanceController {
  private readonly logger = new Logger(AttendanceController.name);

  constructor(
    private readonly attendanceService: AttendanceService,
    private readonly attendancePolicyResolver: AttendancePolicyResolverService,
    private readonly schoolCalendar: SchoolCalendarService,
    private readonly monthlyReport: MonthlyReportService,
    private readonly studentDay: StudentDayService,
  ) {}

  /**
   * Resolve the effective attendance policy (mode + counting policy) for a school.
   * GET /academics/attendance/policy?schoolId=
   */
  @Get('policy')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'view', allowAnySchool: true })
  async getAttendancePolicy(
    @Query('schoolId') schoolId: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<AttendancePolicyResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.attendancePolicyResolver.resolveEffectivePolicy(schoolId || undefined, context);
  }

  /**
   * ACAD-7.B01 (#1247.3, #1250.1) — the school calendar: each day's
   * instructional status and the school's months (BS for a Bikram Sambat
   * archetype). One of `calendarMonth` (school calendar, e.g. 2083-07), `from`
   * and `to`, or neither for the whole academic year (default: the current one).
   * GET /academics/attendance/school-calendar?schoolId=&academicYearId=&calendarMonth=|from=&to=&include=blocks,terms,exams,fees,leave,calendarDates,approvedLeave,gradingPeriods (+partsFrom&partsTo),studentDay (+studentDayDate)
   * R4B-9: each included layer is checked on its own (exams:view, billing:view,
   * staff role for leave); a layer the caller may not see is absent, one that
   * could not be read is null.
   */
  @Get('school-calendar')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'calendar', action: 'view' })
  async getSchoolCalendar(
    @Query('schoolId') schoolId: string,
    @Query('academicYearId') academicYearId: string | undefined,
    @Query('calendarMonth') calendarMonth: string | undefined,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('include') include?: string,
    @Query('view') view?: string,
    @Query('limit') limit?: string,
    @Query('partsFrom') partsFrom?: string,
    @Query('partsTo') partsTo?: string,
    @Query('studentDayDate') studentDayDate?: string,
  ): Promise<SchoolCalendarResponseDto | SchoolCalendarUpcomingResponseDto> {
    if (!schoolId) throw new BadRequestException('schoolId query parameter is required');
    if (view === 'upcoming') {
      const n = limit ? Math.max(1, Math.min(20, parseInt(limit, 10) || 5)) : 5;
      return this.schoolCalendar.upcoming(schoolId, n, this.buildContext(tenant, req));
    }
    if (view) {
      throw new BadRequestException({ code: 'SCHOOL_CALENDAR_VIEW_UNSUPPORTED', message: "view must be 'upcoming' when sent", meta: { view } });
    }
    if (calendarMonth && (from || to)) {
      throw new BadRequestException({ code: 'INVALID_DATE_RANGE', message: 'Send calendarMonth or from/to, not both.', meta: {} });
    }
    const includes = new Set((include ?? '').split(',').map((t) => t.trim()).filter(Boolean));
    if ([...includes].some((t) => !schoolCalendarIncludeSchema.safeParse(t).success)) {
      throw new BadRequestException({
        code: 'SCHOOL_CALENDAR_INCLUDE_INVALID',
        message: `include values must be from: ${schoolCalendarIncludeSchema.options.join(', ')}`,
        meta: { include },
      });
    }
    if (studentDayDate && !/^\d{4}-\d{2}-\d{2}$/.test(studentDayDate)) {
      throw new BadRequestException({ code: 'INVALID_DATE', message: 'studentDayDate must be YYYY-MM-DD', meta: { studentDayDate } });
    }
    const context = this.buildContext(tenant, req);
    const range = this.schoolCalendar.range(
      schoolId,
      {
        academicYearId: academicYearId || undefined,
        calendarMonth,
        from,
        to,
        includeBlocks: includes.has('blocks'),
        includeTerms: includes.has('terms'),
        includeExams: includes.has('exams'),
        includeFees: includes.has('fees'),
        includeLeave: includes.has('leave'),
        includeCalendarDates: includes.has('calendarDates'),
        includeApprovedLeave: includes.has('approvedLeave'),
        includeGradingPeriods: includes.has('gradingPeriods'),
        partsFrom,
        partsTo,
      },
      context,
    );
    if (!includes.has('studentDay')) return range;
    const [calendar, day] = await Promise.all([range, this.studentDay.read(schoolId, studentDayDate || undefined, context)]);
    return { ...calendar, ...(day && { studentDay: day.items, studentDayDate: day.date }) };
  }

  /**
   * Cross-section presence locks for a school + date (D4). Lists students already
   * marked present in some section that day, so the daily-entry UI can lock their
   * rows in subsequent sections under daily_presence. Read-only / policy-agnostic.
   * GET /academics/attendance/presence-locks?schoolId=&date=
   */
  @Get('presence-locks')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'view' })
  async getPresenceLocks(
    @Query('schoolId') schoolId: string,
    @Query('date') date: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<PresenceLockResponseDto> {
    if (!schoolId || !date) {
      throw new BadRequestException('schoolId and date query parameters are required');
    }
    this.logger.log(`GET /academics/attendance/presence-locks — schoolId=${schoolId} date=${date}`);
    const context = this.buildContext(tenant, req);
    return this.attendanceService.getPresenceLocks(schoolId, date, context);
  }

  /**
   * IEMiS attendance export (Layer 4) — the Gregorian month on the monthly
   * report's projection (#1675): `presentDays` is whole attended days, half
   * up. Export-gated: Principal/VP (attendance:*) + TenantAdmin;
   * teachers/staff denied.
   * POST /academics/attendance/iemis-export?schoolId=&yearMonth=YYYY-MM&academicYearId=
   */
  @Post('iemis-export')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'export' })
  async getIemisAttendanceExport(
    @Query('schoolId') schoolId: string,
    @Query('yearMonth') yearMonth: string,
    @Query('academicYearId') academicYearId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<IemisAttendanceExportResponseDto> {
    if (!schoolId) {
      throw new BadRequestException('schoolId query parameter is required');
    }
    if (!yearMonthSchema.safeParse(yearMonth).success) {
      throw new BadRequestException('yearMonth query parameter is required in YYYY-MM format');
    }
    this.logger.log(`POST /academics/attendance/iemis-export — schoolId=${schoolId} yearMonth=${yearMonth}`);
    const context = this.buildContext(tenant, req);
    return this.monthlyReport.iemisExport(schoolId, yearMonth, academicYearId || undefined, context);
  }

  /**
   * ACAD-7.B05 (#1250.5) — who downloaded which month's return and when, for
   * the month picker ("Downloaded 3 Ashwin"). Same gate as the report.
   * GET /academics/attendance/monthly-report/downloads?schoolId=&academicYearId=
   */
  @Get('monthly-report/downloads')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'export' })
  async getMonthlyReportDownloads(
    @Query('schoolId') schoolId: string,
    @Query('academicYearId') academicYearId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<MonthlyReportDownloadsResponseDto> {
    if (!schoolId) throw new BadRequestException('schoolId query parameter is required');
    return this.monthlyReport.downloads(schoolId, academicYearId, this.buildContext(tenant, req));
  }

  /**
   * ACAD-7.B06 (#1250) — the monthly attendance report by school-calendar
   * month (`calendarMonth=2083-07` for a BS school), a read under a neutral
   * route. Same gate as the IEMIS export, whose callers keep working.
   * `format=auto` adds the return in the archetype's template (ACAD-7.B04).
   * GET /academics/attendance/monthly-report?schoolId=&academicYearId=&calendarMonth=&format=json|auto
   */
  @Get('monthly-report')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'export' })
  async getMonthlyReport(
    @Query('schoolId') schoolId: string,
    @Query('academicYearId') academicYearId: string | undefined,
    @Query('calendarMonth') calendarMonth: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('format') format?: string,
  ): Promise<MonthlyAttendanceReportResponseDto> {
    if (!schoolId) throw new BadRequestException('schoolId query parameter is required');
    const parsedFormat = monthlyReportFormatSchema.safeParse(format ?? 'json');
    if (!parsedFormat.success) {
      throw new BadRequestException({ code: 'INVALID_REPORT_FORMAT', message: 'format is json or auto; the platform chooses the reporting template.', meta: { format } });
    }
    this.logger.log(`GET /academics/attendance/monthly-report — schoolId=${schoolId} calendarMonth=${calendarMonth}`);
    return this.monthlyReport.report(schoolId, { academicYearId: academicYearId || undefined, calendarMonth, format: parsedFormat.data }, this.buildContext(tenant, req));
  }

  /**
   * ATT-S1.04 (#1660): the direct school-day writes are retired. A school-day
   * row is derived from section roll call, so a direct write would bypass the
   * day owner, the audit and the version checks. They answer 410 with the
   * route that replaces them.
   */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'create' })
  recordAttendance(): never {
    throw directWriteRetired();
  }

  @Post('bulk')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'create' })
  recordBulkAttendance(): never {
    throw directWriteRetired();
  }

  /**
   * A day's attendance records.
   * GET /academics/attendance?schoolId=&date=[&status=absent,late][&include=guardianContact]
   *   [&teacher=me|&sectionId=][&groupId=][&studentId=][&limit=][&cursor=]
   * Leaders read the school; a teacher's scope keeps them to their students
   * (#1628 R4B-3). Guardian phones are returned, never logged.
   */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'view' })
  async getAttendanceByDate(
    @Query('schoolId') schoolId: string,
    @Query('date') date: string,
    @Query('limit') limit: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('cursor') cursor?: string,
    @Query('status') status?: string,
    @Query('include') include?: string,
    @Query('teacher') teacher?: string,
    @Query('sectionId') sectionId?: string,
    @Query('groupId') groupId?: string,
    @Query('studentId') studentId?: string,
  ): Promise<AttendanceListResponseDto> {
    this.logger.log(
      `GET /academics/attendance — schoolId=${schoolId} date=${date} limit=${limit || '100'} status=${status || '[all]'} include=${include || '[none]'} teacher=${teacher || '[none]'} sectionId=${sectionId ? '[provided]' : '[none]'} groupId=${groupId ? '[provided]' : '[none]'} studentId=${studentId ? '[provided]' : '[none]'} cursor=${cursor ? '[provided]' : '[none]'}`,
    );
    const context = this.buildContext(tenant, req);
    const parsedLimit = limit ? parseInt(limit, 10) : undefined;
    const result = await this.attendanceService.listAttendance(
      {
        schoolId,
        date,
        limit: parsedLimit !== undefined && Number.isFinite(parsedLimit) ? parsedLimit : undefined,
        cursor: cursor || undefined,
        status: status || undefined,
        include: include || undefined,
        teacher: (teacher || undefined) as 'me' | undefined,
        sectionId: sectionId || undefined,
        groupId: groupId || undefined,
        studentId: studentId || undefined,
      },
      context,
    );

    return {
      items: result.items,
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  /**
   * Get daily attendance summary
   * GET /academics/attendance/summary?schoolId=xxx&date=yyyy-mm-dd&academicYearId=xxx
   * With `view=backlog[&teacher=me]`, the attendance backlog instead (#1628 R4B-4).
   */
  @Get('summary')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'view' })
  @UseInterceptors(CacheHeaderInterceptor)
  @CacheTTL(120)
  async getDailyAttendanceSummary(
    @Query('schoolId') schoolId: string,
    @Query('date') date: string,
    @Query('academicYearId') academicYearId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('view') view?: string,
    @Query('teacher') teacher?: string,
  ): Promise<DailyAttendanceSummaryDto | AttendanceBacklogResponseDto> {
    this.logger.log(`GET /academics/attendance/summary — schoolId=${schoolId} date=${date} academicYearId=${academicYearId || '[none]'} view=${view || '[daily]'}`);
    const context = this.buildContext(tenant, req);
    if (view !== undefined) {
      if (view !== 'backlog') throw new BadRequestException({ code: 'INVALID_VIEW', message: "view must be 'backlog'", meta: { fields: ['view'] } });
      if (teacher !== undefined && teacher !== 'me') {
        throw new BadRequestException({ code: 'INVALID_TEACHER', message: "teacher must be 'me'", meta: { fields: ['teacher'] } });
      }
      if (!schoolId) throw new BadRequestException({ code: 'SCHOOL_ID_REQUIRED', message: 'schoolId is required', meta: {} });
      return this.attendanceService.attendanceBacklog(schoolId, { teacher: teacher as 'me' | undefined, academicYearId: academicYearId || undefined }, context);
    }
    // Display surface → include the section-sourced granular overlay.
    return this.attendanceService.getDailyAttendanceSummary(schoolId, date, context, academicYearId || undefined, undefined, true);
  }

  /**
   * Get student attendance
   * GET /academics/attendance/student/:studentId?schoolId=xxx
   */
  @Get('student/:studentId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'view' })
  async getStudentAttendance(
    @Param('studentId') studentId: string,
    @Query('schoolId') schoolId: string,
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<AttendanceResponseDto[]> {
    this.logger.log(`GET /academics/attendance/student/${studentId} — schoolId=${schoolId} startDate=${startDate || '[none]'} endDate=${endDate || '[none]'}`);
    const context = this.buildContext(tenant, req);
    return this.attendanceService.getStudentAttendance(
      studentId,
      startDate,
      endDate,
      context,
      schoolId,
    );
  }

  /**
   * Get student attendance summary
   * GET /academics/attendance/student/:studentId/summary
   * Query params are optional — when dates are omitted, returns all-time summary.
   */
  @Get('student/:studentId/summary')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'view' })
  async getStudentAttendanceSummary(
    @Param('studentId') studentId: string,
    @Query('schoolId') schoolId: string,
    @Query('academicYearId') academicYearId: string,
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StudentAttendanceSummaryDto> {
    this.logger.log(`GET /academics/attendance/student/${studentId}/summary — schoolId=${schoolId || '[none]'} academicYearId=${academicYearId || '[none]'} startDate=${startDate || '[none]'} endDate=${endDate || '[none]'}`);
    const context = this.buildContext(tenant, req);
    return this.attendanceService.getStudentAttendanceSummary(
      studentId,
      schoolId || '',
      academicYearId || '',
      startDate || undefined,
      endDate || undefined,
      context
    );
  }

  // ============================================
  // Attendance Analytics
  // ============================================

  /**
   * Get attendance overview (aggregate dashboard endpoint)
   * GET /academics/attendance/overview?schoolId=xxx&academicYearId=xxx&date=yyyy-mm-dd
   * MUST be defined BEFORE :date/:studentId route
   */
  @Get('overview')
  @UseGuards(PermissionGuard, AcademicAggregatesStaffOnlyGuard)
  @RequirePermission({ resource: 'attendance', action: 'view' })
  async getAttendanceOverview(
    @Query('schoolId') schoolId: string,
    @Query('academicYearId') academicYearId: string,
    @Query('date') date: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<any> {
    this.logger.log(`GET /academics/attendance/overview — schoolId=${schoolId} academicYearId=${academicYearId} date=${date}`);
    const context = this.buildContext(tenant, req);
    return this.attendanceService.getAttendanceOverview(schoolId, academicYearId, date, context);
  }

  /**
   * Get attendance trend (daily summaries over a date range)
   * GET /academics/attendance/trend?schoolId=xxx&startDate=yyyy-mm-dd&endDate=yyyy-mm-dd
   * MUST be defined BEFORE :date/:studentId route
   */
  @Get('trend')
  @UseGuards(PermissionGuard, AcademicAggregatesStaffOnlyGuard)
  @RequirePermission({ resource: 'attendance', action: 'view' })
  @UseInterceptors(CacheHeaderInterceptor)
  @CacheTTL(300)
  async getAttendanceTrend(
    @Query('schoolId') schoolId: string,
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('academicYearId') academicYearId?: string,
  ): Promise<DailyAttendanceSummaryDto[]> {
    this.logger.log(`GET /academics/attendance/trend — schoolId=${schoolId} startDate=${startDate} endDate=${endDate} academicYearId=${academicYearId || '[current]'}`);
    const context = this.buildContext(tenant, req);
    return this.attendanceService.getSchoolAttendanceTrend(schoolId, startDate, endDate, context, academicYearId || undefined);
  }

  /**
   * Get students below attendance threshold
   * GET /academics/attendance/alerts?schoolId=xxx&academicYearId=xxx&threshold=90&startDate=&endDate=&limit=20&cursor=
   * MUST be defined BEFORE :date/:studentId route
   */
  @Get('alerts')
  @UseGuards(PermissionGuard, AcademicAggregatesStaffOnlyGuard)
  @RequirePermission({ resource: 'attendance', action: 'view' })
  async getAttendanceAlerts(
    @Query('schoolId') schoolId: string,
    @Query('academicYearId') academicYearId: string,
    @Query('threshold') threshold: string,
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<AttendanceAlertsResponseDto> {
    this.logger.log(`GET /academics/attendance/alerts — schoolId=${schoolId} academicYearId=${academicYearId} threshold=${threshold || '[policy]'} startDate=${startDate || '[none]'} endDate=${endDate || '[none]'} limit=${limit || '20'} cursor=${cursor ? '[provided]' : '[none]'}`);
    if (!startDate || !endDate) {
      throw new BadRequestException('startDate and endDate are required');
    }
    const context = this.buildContext(tenant, req);
    return this.attendanceService.getAttendanceAlerts(
      schoolId,
      academicYearId,
      threshold ? parseFloat(threshold) : undefined,
      startDate,
      endDate,
      context,
      { limit: Math.min(Math.max(parseInt(limit || '20', 10) || 20, 1), 200), offset: decodeOffset(cursor, 'offset') },
    );
  }

  /**
   * #2393 — the counselor's follow-ups: absences over the last school days with no note.
   * GET /academics/attendance/follow-ups?schoolId=&days=&limit=&cursor=
   * `students:view`, not `attendance:view`: a Counselor holds only the former; the service allows Counselor and Principal.
   */
  @Get('follow-ups')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async getFollowUps(
    @Query('schoolId') schoolId: string,
    @Query('days') days: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<FollowUpsResponse> {
    if (!schoolId) throw new BadRequestException('schoolId is required');
    const pageSize = Math.min(Math.max(parseInt(limit || '50', 10) || 50, 1), 200);
    return this.attendanceService.getFollowUps(
      schoolId, days ? parseInt(days, 10) : undefined, { limit: pageSize, offset: decodeOffset(cursor, 'offset') }, this.buildContext(tenant, req),
    );
  }

  /**
   * Students chronically absent this academic year (ACAD-1.B10), paged.
   * GET /academics/attendance/chronic?schoolId=&academicYearId=&startDate=&endDate=&limit=&cursor=
   * MUST be defined BEFORE :date/:studentId route
   */
  @Get('chronic')
  @UseGuards(PermissionGuard, AcademicAggregatesStaffOnlyGuard)
  @RequirePermission({ resource: 'attendance', action: 'view' })
  async getChronicAbsence(
    @Query('schoolId') schoolId: string,
    @Query('academicYearId') academicYearId: string,
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<ChronicAbsenceResponseDto> {
    this.logger.log(`GET /academics/attendance/chronic — schoolId=${schoolId} academicYearId=${academicYearId} startDate=${startDate || '[none]'} endDate=${endDate || '[none]'} limit=${limit || '50'} cursor=${cursor ? '[provided]' : '[none]'}`);
    if (!schoolId || !academicYearId || !startDate || !endDate) {
      throw new BadRequestException('schoolId, academicYearId, startDate and endDate are required');
    }
    const pageSize = Math.min(Math.max(parseInt(limit || '50', 10) || 50, 1), 200);
    const context = this.buildContext(tenant, req);
    return this.attendanceService.getChronicAbsence(
      schoolId, academicYearId, startDate, endDate, context, { limit: pageSize, offset: decodeOffset(cursor, 'offset') },
    );
  }

  /**
   * Batch per-student attendance trend for the roster sparkline.
   * GET /academics/attendance/student-trends?schoolId=xxx&studentIds=a,b,c&startDate=&endDate=
   * (or `all=true` for every student in the caller's scope)
   * Distinct from /trend (school-wide daily summaries). MUST be defined BEFORE
   * the :date / :studentId routes so it isn't shadowed.
   */
  @Get('student-trends')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'view' })
  async getStudentTrends(
    @Query('schoolId') schoolId: string,
    @Query('studentIds') studentIds: string,
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
    @Query('all') all: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<any> {
    const ids = (studentIds || '').split(',').map((s) => s.trim()).filter(Boolean);
    this.logger.log(`GET /academics/attendance/student-trends — schoolId=${schoolId} ids=${ids.length} all=${all === 'true'} startDate=${startDate || '[none]'} endDate=${endDate || '[none]'}`);
    const context = this.buildContext(tenant, req);
    return this.attendanceService.getStudentTrends(schoolId, ids, startDate, endDate, context, { all: all === 'true' });
  }

  /**
   * The direct school-day edit stays retired (410). A body with `resolution`
   * is the #1660 school-level decision on a direct day that section roll call
   * disagrees with: PATCH /academics/attendance/:date/:studentId
   * { schoolId, resolution: keep_direct | use_sections, expectedVersion, reason? }.
   */
  @Patch(':date/:studentId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'edit' })
  async updateAttendance(
    @Param('date') date: string,
    @Param('studentId') studentId: string,
    @Body() body: unknown,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<AttendanceResponseDto> {
    if (!body || typeof body !== 'object' || !('resolution' in body)) throw directWriteRetired();
    const dto = resolveSchoolDaySchema.safeParse(body);
    if (!dto.success) {
      throw new BadRequestException({
        code: 'ATTENDANCE_RESOLUTION_INVALID',
        message: 'Send schoolId, resolution (keep_direct or use_sections), expectedVersion and an optional reason.',
        meta: { fields: dto.error.issues.map((i) => i.path.join('.')) },
      });
    }
    this.logger.log(`PATCH /academics/attendance/${date}/${studentId} — resolution=${dto.data.resolution}`);
    return this.attendanceService.resolveSchoolDay(date, studentId, dto.data, this.buildContext(tenant, req));
  }

  private buildContext(tenant: TenantContext, req: Request): RequestContext {
    return {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      emailVerified: tenant.emailVerified,
      role: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
    };
  }
}
