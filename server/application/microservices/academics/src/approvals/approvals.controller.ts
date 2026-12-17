import { BadRequestException, Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import type { ApprovalInboxResponseDto } from '@aibrains/shared-types';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import type { RequestContext } from '../common/entities';
import { ApprovalsInboxService } from './approvals-inbox.service';

/** #1601 — GET /academics/approvals/inbox?schoolId= ("Needs you"); staff of the school only, flag `acadApprovalsInbox`. */
@Controller('academics/approvals')
@UseGuards(JwtAuthGuard)
export class ApprovalsController {
  constructor(private readonly inboxService: ApprovalsInboxService) {}

  @Get('inbox')
  @UseGuards(AcademicAggregatesStaffOnlyGuard)
  async inbox(
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ApprovalInboxResponseDto> {
    if (!schoolId) throw new BadRequestException({ code: 'SCHOOL_ID_REQUIRED', message: 'schoolId query parameter is required' });
    const context: RequestContext = {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      emailVerified: tenant.emailVerified,
      role: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
    };
    return this.inboxService.inbox(schoolId, context);
  }
}
