import { BadRequestException, Body, Controller, Get, HttpCode, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { ZodValidationPipe } from 'nestjs-zod';
import { approvalNudgeRequestSchema, type ApprovalInboxResponseDto, type ApprovalNudgeRequestDto } from '@aibrains/shared-types';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import type { RequestContext } from '../common/entities';
import { ApprovalsInboxService } from './approvals-inbox.service';
import { ApprovalsNudgesService, type NudgeOutcome } from './approvals-nudges.service';

/** #1601 — GET /academics/approvals/inbox?schoolId= ("Needs you"); staff of the school only, flag `acadApprovalsInbox`. */
@Controller('academics/approvals')
@UseGuards(JwtAuthGuard)
export class ApprovalsController {
  constructor(
    private readonly inboxService: ApprovalsInboxService,
    private readonly nudgesService: ApprovalsNudgesService,
  ) {}

  @Get('inbox')
  @UseGuards(AcademicAggregatesStaffOnlyGuard)
  async inbox(
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ApprovalInboxResponseDto> {
    if (!schoolId) throw new BadRequestException({ code: 'SCHOOL_ID_REQUIRED', message: 'schoolId query parameter is required' });
    return this.inboxService.inbox(schoolId, this.context(tenant, req));
  }

  /** POST /academics/approvals/nudges?schoolId= — a school lead reminds class teachers of marks still to enter (#1601) or a register not taken (#2420). */
  @Post('nudges')
  @HttpCode(200)
  @UseGuards(AcademicAggregatesStaffOnlyGuard)
  async nudge(
    @Query('schoolId') schoolId: string,
    @Body(new ZodValidationPipe(approvalNudgeRequestSchema)) body: ApprovalNudgeRequestDto,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<{ results: NudgeOutcome[] }> {
    if (!schoolId) throw new BadRequestException({ code: 'SCHOOL_ID_REQUIRED', message: 'schoolId query parameter is required' });
    if (body.reason === 'attendance_not_taken') {
      return this.nudgesService.nudgeAttendance({ schoolId, reason: body.reason, date: body.date, sectionIds: body.sectionIds }, this.context(tenant, req));
    }
    return this.nudgesService.nudgeMarks({
      schoolId,
      reason: body.reason,
      examId: body.examId,
      academicYearId: body.academicYearId,
      sectionIds: body.sectionIds,
    }, this.context(tenant, req));
  }

  private context(tenant: TenantContext, req: Request): RequestContext {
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
