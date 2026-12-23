import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { FinanceFlagGuard } from '../common/flags/finance-flag.guard';
import { Idempotent } from '../common/interceptors/idempotent.interceptor';
import { buildRequestContext } from '../common/entities/base.entity';
import { BilledTwiceDecisionsService } from './billed-twice-decisions.service';
import { BilledTwiceReadGuard, BilledTwiceWriteGuard } from './billed-twice-role.guard';
import type { BilledTwiceDecisionListResponse, BilledTwiceDecisionView } from '@aibrains/shared-types';
import { BilledTwiceDecisionDtoZ } from './billed-twice-decision.dto';

/** #2362: what was decided about a fee billed twice (the Billed twice list's Fix column). */
@Controller('finance/schools/:schoolId/billed-twice/decisions')
@UseGuards(JwtAuthGuard, FinanceFlagGuard('finBilledTwiceDecisions'))
export class BilledTwiceDecisionsController {
  constructor(private readonly decisions: BilledTwiceDecisionsService) {}

  @Get()
  @UseGuards(PermissionGuard, FinanceStaffGuard, BilledTwiceReadGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async list(
    @Param('schoolId') schoolId: string,
    @Query('studentId') studentId: string | undefined,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<BilledTwiceDecisionListResponse> {
    return this.decisions.list(schoolId, buildRequestContext(tenant, req, schoolId), studentId || undefined);
  }

  @Post()
  @Idempotent()
  @UseGuards(PermissionGuard, FinanceStaffGuard, BilledTwiceWriteGuard)
  @RequirePermission({ resource: 'billing', action: 'edit', schoolIdParam: 'schoolId' })
  async decide(
    @Param('schoolId') schoolId: string,
    @Body() dto: BilledTwiceDecisionDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<BilledTwiceDecisionView> {
    return this.decisions.decide(schoolId, dto, buildRequestContext(tenant, req, schoolId));
  }
}
