/**
 * Year rollover runs (#1944 ROLL-1/2/4), under the existing `schools` prefix.
 *
 * GET  /schools/:schoolId/academic-years/:yearId/rollover/plan
 * POST /schools/:schoolId/academic-years/:yearId/rollover/runs
 * GET  /schools/:schoolId/academic-years/:yearId/rollover/runs
 * GET  /schools/:schoolId/academic-years/:yearId/rollover/runs/:runId
 * POST /schools/:schoolId/academic-years/:yearId/rollover/runs/:runId/resume
 * PUT  /schools/:schoolId/academic-years/:yearId/rollover/runs/:runId/steps/:step
 * POST /schools/:schoolId/academic-years/:yearId/rollover/runs/:runId/undo
 *
 * `yearId` is the year being rolled over (the source year). Every route needs
 * `scheduling:create`, as the rollover itself does.
 */
import { BadRequestException, Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantContext, TenantCredentials } from '@app/auth';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequestContext } from '../../common/entities';
import { reportedRolloverStepSchema, rolloverPlanQuerySchema, type RolloverPlanResponse } from '@aibrains/shared-types';
import { RolloverRunsService } from './rollover-runs.service';
import { ReportRolloverStepDtoZ, StartRolloverRunDtoZ, UndoRolloverRunDtoZ } from './rollover-run.dto';
import type { RolloverRun } from './rollover-run.entity';

const ROLLOVER_WRITE = { resource: 'scheduling', action: 'create', schoolIdParam: 'schoolId' } as const;

@Controller('schools/:schoolId/academic-years/:yearId/rollover')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RolloverRunsController {
  constructor(private readonly runs: RolloverRunsService) {}

  @Get('plan')
  @RequirePermission(ROLLOVER_WRITE)
  plan(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @Query() query: Record<string, string>,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<RolloverPlanResponse> {
    const parsed = rolloverPlanQuerySchema.safeParse({
      ...(query.archetype ? { archetype: query.archetype } : {}),
      ...(query.region ? { region: query.region } : {}),
    });
    if (!parsed.success) {
      throw new BadRequestException({ code: 'BAD_QUERY', errorCode: 'BAD_QUERY', message: 'Invalid archetype or region', details: parsed.error.flatten() });
    }
    return this.runs.plan(schoolId, yearId, parsed.data, this.context(tenant, req));
  }

  @Post('runs')
  @RequirePermission(ROLLOVER_WRITE)
  start(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @Body() dto: StartRolloverRunDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<RolloverRun> {
    return this.runs.start(schoolId, yearId, dto, this.context(tenant, req));
  }

  @Get('runs')
  @RequirePermission(ROLLOVER_WRITE)
  list(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<{ items: RolloverRun[] }> {
    return this.runs.list(schoolId, yearId, this.context(tenant, req));
  }

  @Get('runs/:runId')
  @RequirePermission(ROLLOVER_WRITE)
  get(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @Param('runId') runId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<RolloverRun> {
    return this.runs.get(schoolId, yearId, runId, this.context(tenant, req));
  }

  @Post('runs/:runId/resume')
  @HttpCode(HttpStatus.OK)
  @RequirePermission(ROLLOVER_WRITE)
  resume(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @Param('runId') runId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<RolloverRun> {
    return this.runs.resume(schoolId, yearId, runId, this.context(tenant, req));
  }

  @Put('runs/:runId/steps/:step')
  @RequirePermission(ROLLOVER_WRITE)
  reportStep(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @Param('runId') runId: string,
    @Param('step') step: string,
    @Body() dto: ReportRolloverStepDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<RolloverRun> {
    const parsed = reportedRolloverStepSchema.safeParse(step);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'ROLLOVER_STEP_NOT_REPORTABLE',
        errorCode: 'ROLLOVER_STEP_NOT_REPORTABLE',
        message: 'Only the sections, fees, promotion and dues steps are reported.',
      });
    }
    return this.runs.reportStep(schoolId, yearId, runId, parsed.data, dto, this.context(tenant, req));
  }

  @Post('runs/:runId/undo')
  @HttpCode(HttpStatus.OK)
  @RequirePermission(ROLLOVER_WRITE)
  undo(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @Param('runId') runId: string,
    @Body() _dto: UndoRolloverRunDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<RolloverRun> {
    return this.runs.undo(schoolId, yearId, runId, this.context(tenant, req));
  }

  private context(tenant: TenantContext, req: Request): RequestContext {
    return {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      globalRole: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
    };
  }
}
