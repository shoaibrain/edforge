/**
 * Leave Controller - Identity Service
 * 
 * REST API endpoints for staff leave management.
 */

import {
  Controller,
  ForbiddenException,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { Request } from 'express';
import { LeaveService } from './leave.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { RequireGlobalRole } from '../common/decorators/require-global-role.decorator';
import { GlobalRoleGuard } from '../common/guards/global-role.guard';
import { StaffReadGuard } from '../common/guards/staff-read.guard';
import { StaffRecordScopeGuard } from '../common/guards/staff-record-scope.guard';
import { RequestContext } from '../common/entities/base.entity';
import { StaffReadScopeService } from '../common/services/staff-read-scope.service';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { leaveStatusSchema, createLeaveRequestWithValidationSchema } from '@aibrains/shared-types';
import type {
  LeaveCoverItemDto,
  LeaveRequestResponseDto,
  LeaveFilterDto,
  LeaveListResponseDto,
} from '@aibrains/shared-types';
// Sprint C0.b.1 — switch transition endpoints to Zod-validated DTOs so
// malformed bodies return 400 at the controller boundary instead of 500
// from a downstream DDB UpdateItem with an undefined value.
import {
  ApproveLeaveDtoZ,
  RejectLeaveDtoZ,
  CancelLeaveDtoZ,
} from '../common/dto/zod-dtos';

export class CreateLeaveRequestDtoZ extends createZodDto(createLeaveRequestWithValidationSchema) {}

@Controller('staff/:staffId/leave')
@UseGuards(JwtAuthGuard)
export class LeaveController {
  constructor(private readonly leaveService: LeaveService) {}

  // ============================================
  // Create Leave Request
  // ============================================

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async createLeaveRequest(
    @Param('staffId') staffId: string,
    @Body() createDto: CreateLeaveRequestDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<LeaveRequestResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.leaveService.createLeaveRequest(staffId, createDto, context);
  }

  // ============================================
  // Get Leave Request
  // ============================================

  @Get(':leaveId')
  @UseGuards(StaffReadGuard, StaffRecordScopeGuard)
  async getLeaveRequest(
    @Param('staffId') staffId: string,
    @Param('leaveId') leaveId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<LeaveRequestResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.leaveService.getLeaveRequest(staffId, leaveId, context);
  }

  // ============================================
  // List Leave Requests
  // ============================================

  @Get()
  @UseGuards(StaffReadGuard, StaffRecordScopeGuard)
  async listLeaveRequests(
    @Param('staffId') staffId: string,
    @Query() filter: LeaveFilterDto,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<LeaveListResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.leaveService.listLeaveRequests(staffId, context, filter);
  }

  // ============================================
  // Approve Leave Request
  // ============================================

  @Patch(':leaveId/approve')
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async approveLeaveRequest(
    @Param('staffId') staffId: string,
    @Param('leaveId') leaveId: string,
    @Body() approveDto: ApproveLeaveDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<LeaveRequestResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.leaveService.approveLeaveRequest(staffId, leaveId, approveDto, context);
  }

  // ============================================
  // Reject Leave Request
  // ============================================

  @Patch(':leaveId/reject')
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async rejectLeaveRequest(
    @Param('staffId') staffId: string,
    @Param('leaveId') leaveId: string,
    @Body() rejectDto: RejectLeaveDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<LeaveRequestResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.leaveService.rejectLeaveRequest(staffId, leaveId, rejectDto, context);
  }

  // ============================================
  // Cancel Leave Request
  // ============================================

  @Patch(':leaveId/cancel')
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async cancelLeaveRequest(
    @Param('staffId') staffId: string,
    @Param('leaveId') leaveId: string,
    @Body() cancelDto: CancelLeaveDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<LeaveRequestResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.leaveService.cancelLeaveRequest(staffId, leaveId, cancelDto.cancellationReason, context);
  }

  private buildContext(tenant: TenantContext, req: Request): RequestContext {
    return {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      globalRole: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
    };
  }
}

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD');
const MAX_RANGE_DAYS = 400;

export const schoolLeaveQuerySchema = z
  .object({
    from: isoDay,
    to: isoDay,
    status: leaveStatusSchema.optional(),
    view: z.enum(['counts']).optional(),
    involving: z.enum(['me']).optional(),
  })
  .refine((q) => q.from <= q.to, { message: 'from must be on or before to', path: ['to'] })
  .refine((q) => (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 <= MAX_RANGE_DAYS, {
    message: `the range can span at most ${MAX_RANGE_DAYS} days`,
    path: ['to'],
  });
export class SchoolLeaveQueryDtoZ extends createZodDto(schoolLeaveQuerySchema) {}

/**
 * A school's leave in one call (People › Leave, Away today). TenantAdmin, or
 * a Principal / VicePrincipal of that school: leave is HR detail, so a teacher
 * reads only their own through /staff/:staffId/leave.
 */
@Controller('schools/:schoolId/leave')
@UseGuards(JwtAuthGuard, StaffReadGuard)
export class SchoolLeaveController {
  constructor(
    private readonly leaveService: LeaveService,
    private readonly scope: StaffReadScopeService,
  ) {}

  @Get()
  async listSchoolLeave(
    @Param('schoolId') schoolId: string,
    @Query() query: SchoolLeaveQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<
    | { items: LeaveRequestResponseDto[]; truncated: boolean }
    | { items: Array<{ date: string; count: number }>; truncated: boolean }
    | { items: LeaveCoverItemDto[]; truncated: boolean }
  > {
    const context: RequestContext = {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      globalRole: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
    };
    // R4B-9 — the calendar's leave layer: approved leave as a count per day,
    // no names, for anyone holding a staff role at the school.
    if (query.view === 'counts') {
      if (context.globalRole !== 'TenantAdmin' && !(await this.scope.staffSchools(context)).has(schoolId)) {
        throw new ForbiddenException('Only the school\'s staff can read its leave counts');
      }
      return this.leaveService.schoolLeaveCounts(schoolId, { from: query.from as string, to: query.to as string }, context);
    }
    // R4B-11 — a teacher's own leave and the leave they cover (the timetable's cover).
    if (query.involving === 'me') {
      if (context.globalRole !== 'TenantAdmin' && !(await this.scope.staffSchools(context)).has(schoolId)) {
        throw new ForbiddenException('Only the school\'s staff can read their leave and cover');
      }
      return this.leaveService.schoolLeaveInvolvingMe(
        schoolId,
        { from: query.from as string, to: query.to as string, status: query.status },
        context,
      );
    }
    if (context.globalRole !== 'TenantAdmin' && !(await this.scope.leadSchools(context)).has(schoolId)) {
      throw new ForbiddenException('Only an admin or the school\'s principal or vice principal can read its leave');
    }
    return this.leaveService.listSchoolLeave(schoolId, { from: query.from as string, to: query.to as string, status: query.status }, context);
  }
}
