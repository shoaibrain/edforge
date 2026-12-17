import { Controller, Get, Param, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import type { FinanceApprovalsResponse } from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { FinanceFlagGuard } from '../common/flags/finance-flag.guard';
import { buildRequestContext } from '../common/entities/base.entity';
import { ApprovalsService } from './approvals.service';

@Controller('finance/schools/:schoolId/approvals')
@UseGuards(JwtAuthGuard, FinanceFlagGuard('finApprovalsRead'))
export class ApprovalsController {
  constructor(private readonly approvalsService: ApprovalsService) {}

  /** #2200 decision 4 — everything waiting for a finance approval at the school. Finance staff only. */
  @Get()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async waiting(
    @Param('schoolId') schoolId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<FinanceApprovalsResponse> {
    return this.approvalsService.waiting(schoolId, buildRequestContext(tenant, req, schoolId));
  }
}
