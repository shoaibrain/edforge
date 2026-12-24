import { Body, Controller, Get, Param, Put, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, RequirePermission } from '@app/auth';
import type { CreditNoteReasonsResponse } from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { FinanceFlagGuard } from '../common/flags/finance-flag.guard';
import { SetCreditNoteReasonLabelsDtoZ } from '../common/dto/zod-dtos';
import { buildRequestContext } from '../common/entities/base.entity';
import { CreditNoteReasonsService } from './credit-note-reasons.service';

@Controller('finance/schools/:schoolId/credit-note-reasons')
@UseGuards(JwtAuthGuard, FinanceFlagGuard('finCreditNoteReasons'))
export class CreditNoteReasonsController {
  constructor(private readonly reasons: CreditNoteReasonsService) {}

  @Get()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async list(
    @Param('schoolId') schoolId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<CreditNoteReasonsResponse> {
    return this.reasons.list(schoolId, buildRequestContext(tenant, req, schoolId));
  }

  @Put()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'manage', schoolIdParam: 'schoolId' })
  async set(
    @Param('schoolId') schoolId: string,
    @Body() dto: SetCreditNoteReasonLabelsDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<CreditNoteReasonsResponse> {
    return this.reasons.set(schoolId, dto, buildRequestContext(tenant, req, schoolId));
  }
}
