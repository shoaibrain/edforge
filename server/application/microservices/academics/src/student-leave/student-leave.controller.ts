import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import {
  createStudentLeaveSchema,
  updateStudentLeaveSchema,
  type StudentLeaveListDto,
  type StudentLeaveResponseDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import { CreateStudentLeaveDtoZ, StudentLeaveQueueQueryDtoZ, StudentLeaveSchoolQueryDtoZ, UpdateStudentLeaveDtoZ } from '../common/dto/zod-dtos';
import type { RequestContext } from '../common/entities';
import { StudentLeaveService } from './student-leave.service';

function contextOf(tenant: TenantContext, req: Request): RequestContext {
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

/**
 * #1778 — a student's leave requests. Every route needs `attendance:view`
 * (guardians hold it); the service then narrows by relation: guardians their
 * own children, teachers their own students, approval for leaders and teachers.
 */
@Controller('academics/students/:studentId/leave-requests')
@UseGuards(JwtAuthGuard)
export class StudentLeaveController {
  constructor(private readonly leave: StudentLeaveService) {}

  /** GET /academics/students/:studentId/leave-requests?schoolId= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'view' })
  async list(@Param('studentId') studentId: string, @Query() q: StudentLeaveSchoolQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<StudentLeaveListDto> {
    return this.leave.listForStudent(q.schoolId, studentId, contextOf(tenant, req));
  }

  /** POST /academics/students/:studentId/leave-requests?schoolId= */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'view' })
  @StrictBody(createStudentLeaveSchema, 'students.leave.create')
  async create(
    @Param('studentId') studentId: string,
    @Query() q: StudentLeaveSchoolQueryDtoZ,
    @Body() dto: CreateStudentLeaveDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<StudentLeaveResponseDto> {
    return this.leave.create(q.schoolId, studentId, dto, contextOf(tenant, req));
  }

  /** PATCH /academics/students/:studentId/leave-requests/:leaveId?schoolId= — approve, reject or cancel. */
  @Patch(':leaveId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'view' })
  @StrictBody(updateStudentLeaveSchema, 'students.leave.update')
  async update(
    @Param('studentId') studentId: string,
    @Param('leaveId') leaveId: string,
    @Query() q: StudentLeaveSchoolQueryDtoZ,
    @Body() dto: UpdateStudentLeaveDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<StudentLeaveResponseDto> {
    return this.leave.update(q.schoolId, studentId, leaveId, dto, contextOf(tenant, req));
  }
}

/** #1778 — the school's leave queue, for staff. */
@Controller('academics/leave-requests')
@UseGuards(JwtAuthGuard)
export class StudentLeaveQueueController {
  constructor(private readonly leave: StudentLeaveService) {}

  /** GET /academics/leave-requests?schoolId=&status=&from=&to= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'view' })
  async queue(@Query() q: StudentLeaveQueueQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<StudentLeaveListDto> {
    return this.leave.queue(q, contextOf(tenant, req));
  }
}
