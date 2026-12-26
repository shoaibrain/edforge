/**
 * Dashboard Controller
 *
 * GET /academics/dashboard/overview — aggregated overview data
 * for the Academics module landing page.
 */

import {
  BadRequestException,
  Controller,
  Get,
  Query,
  UseGuards,
  Req,
  Logger,
  Header,
} from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { DashboardService } from './dashboard.service';
import { DASHBOARD_INCLUDES, DashboardInclude, DashboardOverviewDto } from './dashboard.dto';
import { RequestContext } from '../common/entities';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';

@Controller('academics/dashboard')
@UseGuards(JwtAuthGuard)
export class DashboardController {
  private readonly logger = new Logger(DashboardController.name);

  constructor(private readonly dashboardService: DashboardService) {}

  /**
   * Aggregated overview endpoint.
   * Returns enrollment summary, active sections count, and today's
   * attendance summary in a single response.
   *
   * GET /academics/dashboard/overview?schoolId=X&academicYearId=Y&date=Z&include=trend,alerts
   * `include` (opt-in): trend and alerts (need attendance:view) add the attendance trend and the at-risk count; setup (school-wide staff only) adds the first-day setup steps; families (flag acadFamilyCount; TenantAdmin, Principal, VicePrincipal, Accountant) adds familyCount.
   */
  @Get('overview')
  @UseGuards(AcademicAggregatesStaffOnlyGuard)
  @Header('Cache-Control', 'private, no-store')
  async getOverview(
    @Query('schoolId') schoolId: string,
    @Query('academicYearId') academicYearId: string,
    @Query('date') date: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('include') include?: string,
  ): Promise<DashboardOverviewDto> {
    const includes = new Set((include ?? '').split(',').map((t) => t.trim()).filter(Boolean));
    if ([...includes].some((t) => !(DASHBOARD_INCLUDES as readonly string[]).includes(t))) {
      throw new BadRequestException({
        code: 'DASHBOARD_INCLUDE_INVALID',
        message: `include values must be from: ${DASHBOARD_INCLUDES.join(', ')}`,
        meta: { include },
      });
    }
    const context = this.buildContext(tenant, req);
    const start = Date.now();

    const result = await this.dashboardService.getOverview(
      schoolId,
      academicYearId,
      date,
      context,
      includes as Set<DashboardInclude>,
    );

    this.logger.log(
      `Dashboard overview for school=${schoolId} completed in ${Date.now() - start}ms (cache=${result._cached ? 'HIT' : 'MISS'})`,
    );

    return result;
  }

  private buildContext(tenant: TenantContext, req: Request): RequestContext {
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
