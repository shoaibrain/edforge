import { Controller, Get, Param, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import type { LedgerAuditPage } from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { buildRequestContext } from '../common/entities/base.entity';
import { LedgerAuditQueryDtoZ } from '../common/dto/zod-dtos';
import { LedgerAuditService } from './ledger-audit.service';

/**
 * `GET /finance/schools/:schoolId/audit?entityType=&entityId=&limit=&cursor=`
 * (FIN-4.7). Finance staff at the school, or TenantAdmin.
 */
@Controller('finance/schools/:schoolId/audit')
@UseGuards(JwtAuthGuard)
export class LedgerAuditController {
  constructor(private readonly ledgerAudit: LedgerAuditService) {}

  @Get()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async list(
    @Param('schoolId') schoolId: string,
    @Query() query: LedgerAuditQueryDtoZ,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<LedgerAuditPage> {
    const context = buildRequestContext(tenant, req, schoolId);
    return this.ledgerAudit.list(schoolId, query, context);
  }
}
