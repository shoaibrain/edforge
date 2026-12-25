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
  Put,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
  HttpCode,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import { Request } from 'express';
import { LeaveService } from './leave.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { STAFF_SELF_WRITE_REQ, StaffWriteNoSelf, StaffWriteScopeGuard, StaffWriteSelf } from '../common/guards/staff-write-scope.guard';
import { StaffReadGuard } from '../common/guards/staff-read.guard';
import { StaffRecordScopeGuard } from '../common/guards/staff-record-scope.guard';
import { RequestContext } from '../common/entities/base.entity';
import { StaffReadScopeService } from '../common/services/staff-read-scope.service';
import { createZodDto } from 'nestjs-zod';
import { academicFlagOn } from '@app/common-utils';
import { leaveStatusSchema, createLeaveRequestWithValidationSchema, schoolLeaveQuerySchema, reopenLeaveSchema, setLeaveClassCoverSchema } from '@aibrains/shared-types';
import type {
  LeaveRequestResponseDto,
  LeaveFilterDto,
  LeaveListResponseDto,
  SchoolLeaveResponse,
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
export class ReopenLeaveDtoZ extends createZodDto(reopenLeaveSchema) {}
export class SetLeaveClassCoverDtoZ extends createZodDto(setLeaveClassCoverSchema) {}

@Controller('staff/:staffId/leave')
@UseGuards(JwtAuthGuard)
export class LeaveController {
  constructor(private readonly leaveService: LeaveService) {}

  // ============================================
  // Create Leave Request
  // ============================================

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(StaffWriteScopeGuard)
  @StaffWriteSelf()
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
  @UseGuards(StaffWriteScopeGuard)
  @StaffWriteNoSelf()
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
  @UseGuards(StaffWriteScopeGuard)
  @StaffWriteNoSelf()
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
  @UseGuards(StaffWriteScopeGuard)
  @StaffWriteSelf()
  async cancelLeaveRequest(
    @Param('staffId') staffId: string,
    @Param('leaveId') leaveId: string,
    @Body() cancelDto: CancelLeaveDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<LeaveRequestResponseDto> {
    const context = this.buildContext(tenant, req);
    const selfWithdraw = (req as unknown as Record<string, unknown>)[STAFF_SELF_WRITE_REQ] === true;
    return this.leaveService.cancelLeaveRequest(staffId, leaveId, cancelDto.cancellationReason, context, { onlyPending: selfWithdraw });
  }

  @Patch(':leaveId/reopen')
  @UseGuards(StaffWriteScopeGuard)
  @StaffWriteNoSelf()
  async reopenLeaveRequest(
    @Param('staffId') staffId: string,
    @Param('leaveId') leaveId: string,
    @Body() reopenDto: ReopenLeaveDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<LeaveRequestResponseDto> {
    return this.leaveService.reopenLeaveRequest(staffId, leaveId, reopenDto, this.buildContext(tenant, req));
  }

  @Put(':leaveId/cover')
  @UseGuards(StaffWriteScopeGuard)
  @StaffWriteNoSelf()
  async setClassCover(
    @Param('staffId') staffId: string,
    @Param('leaveId') leaveId: string,
    @Body() coverDto: SetLeaveClassCoverDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<LeaveRequestResponseDto> {
    return this.leaveService.setClassCover(staffId, leaveId, coverDto, this.buildContext(tenant, req));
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
  ): Promise<SchoolLeaveResponse | Awaited<ReturnType<LeaveService['schoolCover']>>> {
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
    // Who covers whom, for a class's day: names and dates only, no reason or type.
    if (query.view === 'cover') {
      if (!(await academicFlagOn('acadStaffCoverRead', context.tenantId))) {
        throw new NotFoundException({ code: 'STAFF_COVER_READ_DISABLED', message: 'The cover list is not turned on for this school', meta: { flag: 'acadStaffCoverRead' } });
      }
      if (context.globalRole !== 'TenantAdmin' && !(await this.scope.staffSchools(context)).has(schoolId)) {
        throw new ForbiddenException("Only the school's staff can read who covers");
      }
      return this.leaveService.schoolCover(schoolId, { from: query.from as string, to: query.to as string }, context);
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
