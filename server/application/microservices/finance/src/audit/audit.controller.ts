/**
 * FinanceAuditController — Sprint 0.3
 *
 * Read endpoint for the finance bulk-export audit trail. Operators with
 * the `billing:view` permission can query the events emitted by the
 * bulk-export workflows (Sprints F/G land the emitters).
 *
 * `GET /finance/audit/bulk-export?from=&to=&schoolId=&operatorId=&eventType=&limit=&cursor=`
 *
 * Tenant-scoped: PK is always the caller's tenantId; the JWT guarantees
 * tenant isolation. Within the tenant (FIN-1.4): TenantAdmin may read every
 * school's events, with or without `schoolId`; anyone else must name a
 * `schoolId` where they hold a finance-staff role, and sees that school's
 * events only.
 */

import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { FinanceAuditService } from '../common/services/finance-audit.service';
import {
  buildRequestContext,
  PaginatedResult,
} from '../common/entities/base.entity';
import {
  FinanceAuditEventEntity,
  FinanceAuditEventType,
} from '../common/entities/finance-audit-event.entity';

@Controller('finance/audit')
@UseGuards(JwtAuthGuard)
export class FinanceAuditController {
  constructor(private readonly financeAuditService: FinanceAuditService) {}

  @Get('bulk-export')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view' })
  async listBulkExportEvents(
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('schoolId') schoolId: string,
    @Query('operatorId') operatorId: string,
    @Query('eventType') eventType: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<PaginatedResult<FinanceAuditEventEntity>> {
    const context = buildRequestContext(tenant, req);
    return this.financeAuditService.list(
      {
        from: from || undefined,
        to: to || undefined,
        schoolId: schoolId || undefined,
        operatorId: operatorId || undefined,
        eventType: (eventType as FinanceAuditEventType) || undefined,
        limit: limit ? parseInt(limit, 10) : undefined,
        cursor: cursor || undefined,
      },
      context,
    );
  }
}
