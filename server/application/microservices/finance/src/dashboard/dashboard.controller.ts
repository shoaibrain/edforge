/**
 * Dashboard Controller
 *
 * Provides financial dashboard endpoints for admin users.
 */

import { Controller, Get, Param, Query, UseGuards, Req } from '@nestjs/common';
import { Request } from 'express';
import { DashboardService, DashboardSummary, OpenFigures } from './dashboard.service';
import { OverviewListsService, type OverviewLists } from './overview-lists.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { buildRequestContext } from '../common/entities/base.entity';

@Controller('finance/schools/:schoolId/dashboard')
@UseGuards(JwtAuthGuard)
export class DashboardController {
  constructor(
    private readonly dashboardService: DashboardService,
    private readonly overviewLists: OverviewListsService,
  ) {}

  @Get('summary')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async getSummary(
    @Param('schoolId') schoolId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('academicYear') academicYear: string,
    @Query('academicYearId') academicYearId: string,
    @Query('month') month: string,
    @Query('excludeDrafts') excludeDrafts: string,
    @Query('feeType') feeType: string,
    @Query('termId') termId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
    /** `overview`: the overview page's lists in the same answer (flag `finPageReads`). */
    @Query('include') include?: string,
    @Query('termFrom') termFrom?: string,
    @Query('termTo') termTo?: string,
    /** `open`: the late and draft figures only, read from the open and draft bills. */
    @Query('figures') only?: string,
  ): Promise<(DashboardSummary & { overview?: OverviewLists }) | OpenFigures> {
    const context = buildRequestContext(tenant, req, schoolId);
    if (only === 'open') {
      return this.dashboardService.getOpenFigures(schoolId, context, {
        academicYear: academicYear || undefined,
        academicYearId: academicYearId || undefined,
      });
    }
    const summary = this.dashboardService.getSummary(schoolId, context, {
      from: from || undefined,
      to: to || undefined,
      academicYear: academicYear || undefined,
      academicYearId: academicYearId || undefined,
      month: month || undefined,
      feeType: feeType || undefined,
      termId: termId || undefined,
      // FB-0.3(b) — default TRUE; only the literal 'false' opts drafts back
      // into the headline figures.
      excludeDrafts: excludeDrafts !== 'false',
    });
    if (include !== 'overview') return summary;
    const [figures, overview] = await Promise.all([
      summary,
      this.overviewLists.read(schoolId, context, { from: termFrom || undefined, to: termTo || undefined }),
    ]);
    return overview ? { ...figures, overview } : figures;
  }
}
