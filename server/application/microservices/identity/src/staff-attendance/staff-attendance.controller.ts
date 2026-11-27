import { Body, Controller, Get, Param, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { createZodDto } from 'nestjs-zod';
import {
  markStaffAttendanceSchema,
  staffAttendanceQuerySchema,
  type MarkStaffAttendanceDto,
  type StaffAttendanceDayDto,
  type StaffAttendanceRangeResponseDto,
} from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { StaffReadGuard } from '../common/guards/staff-read.guard';
import type { RequestContext } from '../common/entities/base.entity';
import { StaffAttendanceService } from './staff-attendance.service';

export class MarkStaffAttendanceDtoZ extends createZodDto(markStaffAttendanceSchema) {}
export class StaffAttendanceQueryDtoZ extends createZodDto(staffAttendanceQuerySchema) {}

/**
 * Staff attendance (hajiri), per school and day. Only a school that has turned
 * `features.staffAttendance` on can be marked; reading says whether it is on.
 * TenantAdmin, or a Principal / VicePrincipal of the school.
 */
@Controller('schools/:schoolId/staff-attendance')
@UseGuards(JwtAuthGuard, StaffReadGuard)
export class StaffAttendanceController {
  constructor(private readonly attendance: StaffAttendanceService) {}

  @Get()
  async listRange(
    @Param('schoolId') schoolId: string,
    @Query() query: StaffAttendanceQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<StaffAttendanceRangeResponseDto> {
    const context = buildContext(tenant, req);
    await this.attendance.assertCanManage(schoolId, context);
    return this.attendance.listRange(schoolId, query.from as string, query.to as string, context);
  }

  @Put(':date')
  async markDay(
    @Param('schoolId') schoolId: string,
    @Param('date') date: string,
    @Body() body: MarkStaffAttendanceDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<StaffAttendanceDayDto> {
    const context = buildContext(tenant, req);
    await this.attendance.assertCanManage(schoolId, context);
    return this.attendance.markDay(schoolId, date, markStaffAttendanceSchema.parse(body) as MarkStaffAttendanceDto, context);
  }
}

function buildContext(tenant: TenantContext, req: Request): RequestContext {
  return {
    userId: tenant.userId,
    tenantId: tenant.tenantId,
    email: tenant.email,
    globalRole: tenant.globalRole,
    jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
    username: tenant.username,
  };
}
