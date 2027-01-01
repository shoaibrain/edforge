import { Body, Controller, Get, Param, Put, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, RequirePermission } from '@app/auth';
import type { BillingMonthsResponse } from '@aibrains/shared-types';
import { BillingMonthsService } from './billing-months.service';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { FinanceFlagGuard } from '../common/flags/finance-flag.guard';
import { CounterMethodsEditorGuard } from '../payment-gateways/counter-methods-editor.guard';
import { SaveBillingMonthsDtoZ } from '../common/dto/zod-dtos';
import { buildRequestContext } from '../common/entities/base.entity';

@Controller('finance/schools/:schoolId/billing-months')
@UseGuards(JwtAuthGuard)
export class BillingMonthsController {
  constructor(private readonly billingMonthsService: BillingMonthsService) {}

  /** The months the school bills monthly fees; all twelve while the switch is off. */
  @Get()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async get(
    @Param('schoolId') schoolId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<BillingMonthsResponse> {
    return this.billingMonthsService.get(schoolId, buildRequestContext(tenant, req, schoolId));
  }

  /** TenantAdmin, Principal or Accountant; a Vice Principal only reads. */
  @Put()
  @UseGuards(FinanceFlagGuard('finBilledMonths'), PermissionGuard, FinanceStaffGuard, CounterMethodsEditorGuard)
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async save(
    @Param('schoolId') schoolId: string,
    @Body() dto: SaveBillingMonthsDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<BillingMonthsResponse> {
    return this.billingMonthsService.save(schoolId, dto, buildRequestContext(tenant, req, schoolId));
  }
}
