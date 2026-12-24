/**
 * #2381 — an exam's results publish at a set time.
 *
 *   GET    /academics/exams/:examId/results-schedule?schoolId=  result-cards:view
 *   PUT    /academics/exams/:examId/results-schedule?schoolId=  result-cards:manage  { publishAt, notes? }
 *   DELETE /academics/exams/:examId/results-schedule?schoolId=  result-cards:manage
 *
 * Setting, changing and cancelling is for the principal and the school admin:
 * `result-cards:manage` is held through the principal's `result-cards:*` (and
 * the tenant admin bypass), not by the vice principal's publish grant.
 */
import { Body, Controller, Delete, Get, Logger, Param, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { RequestContext } from '../common/entities';
import { ResultsScheduleService } from './results-schedule.service';
import { SetResultsScheduleDto } from './results-schedule.dto';
import type { ResultsScheduleResponse } from './results-schedule';

@Controller('academics/exams/:examId/results-schedule')
@UseGuards(JwtAuthGuard)
export class ResultsScheduleController {
  private readonly logger = new Logger(ResultsScheduleController.name);

  constructor(private readonly schedules: ResultsScheduleService) {}

  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'result-cards', action: 'view' })
  async getSchedule(
    @Param('examId') examId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ResultsScheduleResponse> {
    return this.schedules.get(schoolId, examId, this.context(tenant, req));
  }

  @Put()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'result-cards', action: 'manage' })
  async setSchedule(
    @Param('examId') examId: string,
    @Query('schoolId') schoolId: string,
    @Body() body: SetResultsScheduleDto,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ResultsScheduleResponse> {
    this.logger.log(`PUT /academics/exams/${examId}/results-schedule`);
    return this.schedules.set(schoolId, examId, body, this.context(tenant, req));
  }

  @Delete()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'result-cards', action: 'manage' })
  async cancelSchedule(
    @Param('examId') examId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ResultsScheduleResponse> {
    this.logger.log(`DELETE /academics/exams/${examId}/results-schedule`);
    return this.schedules.cancel(schoolId, examId, this.context(tenant, req));
  }

  private context(tenant: TenantContext, req: Request): RequestContext {
    return {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      emailVerified: tenant.emailVerified,
      role: tenant.globalRole,
      jwtToken: (req.headers.authorization || '').replace(/^Bearer\s+/i, ''),
    };
  }
}
