/**
 * Section Attendance Controller (Ed-Fi: StudentSectionAttendanceEvent)
 *
 * Endpoints for per-section attendance CRUD.
 * Section attendance is the primary entry point for teachers.
 */

import { attendanceScanBatchSchema, bulkSectionAttendanceSchema, clearSectionAttendanceQuerySchema, createSectionAttendanceSchema, updateSectionAttendanceSchema } from '@aibrains/shared-types';
import { StrictBody } from '../common/dto/strict-body';
import { BulkSectionAttendanceDtoZ, CreateSectionAttendanceDtoZ, UpdateSectionAttendanceDtoZ } from '../common/dto/zod-dtos';
import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  HttpCode,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
  Res,
  Logger,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { SectionAttendanceService } from './section-attendance.service';
import { AbsenceNoticeScheduler } from '../messaging/absence-notices/absence-notice-scheduler.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { SectionStaffWrite } from '../common/decorators/section-staff-write.decorator';
import {
  SectionAttendanceResponseDto,
  BulkSectionAttendanceResponseDto,
  SectionAttendanceRangeResponseDto,
  type AttendanceScanBatchDto,
  type AttendanceScanBatchResponseDto,
} from '@aibrains/shared-types';
import { ZodValidationPipe } from 'nestjs-zod';
import { RequestContext } from '../common/entities';
import { CheckedSchool } from '../common/decorators/checked-school.decorator';

interface SectionAttendanceListResponseDto {
  items: SectionAttendanceResponseDto[];
  lastEvaluatedKey?: string;
  hasMore: boolean;
}

@Controller('academics/section-attendance')
@UseGuards(JwtAuthGuard)
export class SectionAttendanceController {
  private readonly logger = new Logger(SectionAttendanceController.name);

  constructor(
    private readonly sectionAttendanceService: SectionAttendanceService,
    @Optional() private readonly absenceNotices?: AbsenceNoticeScheduler,
  ) {}

  /**
   * Record single section attendance
   * POST /academics/section-attendance
   */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'create' })
  @SectionStaffWrite()
  @StrictBody(createSectionAttendanceSchema, 'sectionAttendance.record')
  async recordSectionAttendance(
    @Body() dto: CreateSectionAttendanceDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SectionAttendanceResponseDto> {
    this.logger.log(`POST /academics/section-attendance — bodyKeys=${Object.keys(dto).join(',')}`);
    const context = this.buildContext(tenant, req);
    const saved = await this.sectionAttendanceService.recordSectionAttendance(dto, context);
    await this.absenceNotices?.afterSave({ schoolId: saved.schoolId, date: saved.date, studentIds: [saved.studentId] }, context);
    return saved;
  }

  /**
   * Record bulk section attendance
   * POST /academics/section-attendance/bulk
   */
  @Post('bulk')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'create' })
  @SectionStaffWrite()
  @StrictBody(bulkSectionAttendanceSchema, 'sectionAttendance.bulk')
  async recordBulkSectionAttendance(
    @Body() bulkDto: BulkSectionAttendanceDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res({ passthrough: true }) res?: Response,
  ): Promise<BulkSectionAttendanceResponseDto> {
    this.logger.log(`POST /academics/section-attendance/bulk — bodyKeys=${Object.keys(bulkDto).join(',')}`);
    const context = this.buildContext(tenant, req);
    const result = await this.sectionAttendanceService.recordBulkSectionAttendance(bulkDto, context);
    await this.absenceNotices?.afterSave({ schoolId: bulkDto.schoolId, date: bulkDto.date, studentIds: bulkDto.records.map((r) => r.studentId) }, context);
    // #1806: some rows were not saved. 207 says so in the status line; `outcomes` says which and why.
    if (!result.success) res?.status(207);
    return result;
  }

  /**
   * #1934 — a scan station's queued scans, behind `acadQrScan`.
   * POST /academics/section-attendance/scans
   * Each scan marks the student present in their register classroom for the day; one result per scan.
   */
  @Post('scans')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'create' })
  @StrictBody(attendanceScanBatchSchema, 'sectionAttendance.scans')
  async recordScans(
    @Body(new ZodValidationPipe(attendanceScanBatchSchema)) dto: AttendanceScanBatchDto,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<AttendanceScanBatchResponseDto> {
    this.logger.log(`POST /academics/section-attendance/scans — schoolId=${dto.schoolId} scans=${dto.scans.length}`);
    const context = this.buildContext(tenant, req);
    const result = await this.sectionAttendanceService.recordScans(dto, context);
    const arrived = result.results.filter((r) => r.studentId && r.marks.some((m) => m.result === 'created' || m.result === 'updated')).map((r) => r.studentId!);
    await this.absenceNotices?.afterSave({ schoolId: dto.schoolId, studentIds: arrived }, context);
    return result;
  }

  /**
   * Get section attendance for a date
   * GET /academics/section-attendance?sectionId=xxx&schoolId=xxx&date=yyyy-mm-dd
   * or, grouped by date (ACAD-4.B02), &from=yyyy-mm-dd&to=yyyy-mm-dd
   */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'view' })
  async getSectionAttendanceByDate(
    @Query('sectionId') sectionId: string,
    @Query('schoolId') schoolId: string,
    @Query('date') date: string,
    @Query('limit') limit: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ): Promise<SectionAttendanceListResponseDto | SectionAttendanceRangeResponseDto> {
    this.logger.log(`GET /academics/section-attendance — sectionId=${sectionId} schoolId=${schoolId} date=${date} from=${from} to=${to} limit=${limit || '100'}`);
    const context = this.buildContext(tenant, req);
    if (from !== undefined || to !== undefined) {
      if (date !== undefined) {
        throw new BadRequestException({
          code: 'SECTION_ATTENDANCE_RANGE_INVALID', message: 'Send either date, or from and to.', meta: { fields: ['date'] },
        });
      }
      return this.sectionAttendanceService.getSectionAttendanceRange({ sectionId, schoolId, from, to }, context);
    }
    const result = await this.sectionAttendanceService.getSectionAttendanceByDate(
      sectionId, schoolId, date, context,
      limit ? parseInt(limit, 10) : 100,
    );
    return {
      items: result.items,
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
    };
  }

  /**
   * Get student section attendance history
   * GET /academics/section-attendance/student/:studentId
   */
  @Get('student/:studentId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'view' })
  async getStudentSectionAttendance(
    @Param('studentId') studentId: string,
    @Query('sectionId') sectionId: string,
    @Query('schoolId') schoolId: string,
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SectionAttendanceResponseDto[]> {
    this.logger.log(`GET /academics/section-attendance/student/${studentId} — sectionId=${sectionId || '[none]'} schoolId=${schoolId || '[none]'} startDate=${startDate || '[none]'} endDate=${endDate || '[none]'}`);
    const context = this.buildContext(tenant, req);
    return this.sectionAttendanceService.getStudentSectionAttendance(
      studentId, context,
      sectionId || undefined,
      startDate || undefined,
      endDate || undefined,
      schoolId || undefined,
    );
  }

  /**
   * Update section attendance (correction)
   * PATCH /academics/section-attendance/:date/:sectionId/:studentId?schoolId=xxx
   */
  @Patch(':date/:sectionId/:studentId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'edit' })
  @SectionStaffWrite()
  @StrictBody(updateSectionAttendanceSchema, 'sectionAttendance.update')
  async updateSectionAttendance(
    @Param('date') date: string,
    @Param('sectionId') sectionId: string,
    @Param('studentId') studentId: string,
    @Body() updateDto: UpdateSectionAttendanceDtoZ,
    @Query('schoolId') _schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @CheckedSchool() checkedSchoolId?: string,
  ): Promise<SectionAttendanceResponseDto> {
    this.logger.log(`PATCH /academics/section-attendance/${date}/${sectionId}/${studentId} — schoolId=${_schoolId} bodyKeys=${Object.keys(updateDto).join(',')}`);
    const context = this.buildContext(tenant, req);
    const saved = await this.sectionAttendanceService.updateSectionAttendance(
      date, sectionId, studentId, updateDto, context, checkedSchoolId,
    );
    await this.absenceNotices?.afterSave({ schoolId: saved.schoolId, date: saved.date, studentIds: [saved.studentId] }, context);
    return saved;
  }

  /**
   * Clear one student's saved mark for a date (ACAD-4.B05), audited.
   * DELETE /academics/section-attendance/:date/:sectionId/:studentId?schoolId=xxx[&expectedVersion=n][&mutationId=uuid]
   */
  @Delete(':date/:sectionId/:studentId')
  @HttpCode(204)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'edit' })
  @SectionStaffWrite()
  async clearSectionAttendance(
    @Param('date') date: string,
    @Param('sectionId') sectionId: string,
    @Param('studentId') studentId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('expectedVersion') expectedVersion?: string,
    @Query('mutationId') mutationId?: string,
  ): Promise<void> {
    this.logger.log(`DELETE /academics/section-attendance/${date}/${sectionId}/${studentId} — schoolId=${schoolId}`);
    if (!schoolId) throw new BadRequestException({ code: 'SCHOOL_ID_REQUIRED', message: 'schoolId is required' });
    const opts = clearSectionAttendanceQuerySchema.safeParse({ expectedVersion, mutationId });
    if (!opts.success) {
      throw new BadRequestException({
        code: 'SECTION_ATTENDANCE_CLEAR_INVALID',
        message: 'expectedVersion must be a whole number and mutationId a UUID.',
        meta: { fields: opts.error.issues.map((i) => i.path.join('.')) },
      });
    }
    const context = this.buildContext(tenant, req);
    await this.sectionAttendanceService.clearSectionAttendance(date, sectionId, studentId, schoolId, context, opts.data);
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
