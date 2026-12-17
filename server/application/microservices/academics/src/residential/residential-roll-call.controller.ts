/**
 * #1947 — roll call under `/academics/schools/:schoolId/...`, behind
 * `acadRollCall` and the residential gate (school administration with
 * whole-school access).
 */
import { Body, Controller, Get, Param, ParseUUIDPipe, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import type { RollCallAlertsResponseDto, RollCallSheetResponseDto } from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { ResidenceWardenAccess } from '../common/decorators/residence-warden-access.decorator';
import { RollCallAlertsQueryDtoZ, SaveRollCallDtoZ } from '../common/dto/zod-dtos';
import { contextOf } from './residential.controller';
import { ResidentialRollCallService } from './residential-roll-call.service';

@Controller('academics/schools/:schoolId')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ResidentialRollCallController {
  constructor(private readonly rollCalls: ResidentialRollCallService) {}

  @Get('residences/:residenceId/roll-calls/:date/:session')
  @RequirePermission({ resource: 'students', action: 'view' })
  @ResidenceWardenAccess()
  sheet(
    @Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('residenceId', ParseUUIDPipe) residenceId: string,
    @Param('date') date: string, @Param('session') session: string, @TenantCredentials() tenant: TenantContext, @Req() req: Request,
  ): Promise<RollCallSheetResponseDto> {
    return this.rollCalls.sheet(schoolId, residenceId, date, session, contextOf(tenant, req));
  }

  @Put('residences/:residenceId/roll-calls/:date/:session')
  @RequirePermission({ resource: 'students', action: 'edit' })
  @ResidenceWardenAccess()
  save(
    @Param('schoolId', ParseUUIDPipe) schoolId: string, @Param('residenceId', ParseUUIDPipe) residenceId: string,
    @Param('date') date: string, @Param('session') session: string, @Body() dto: SaveRollCallDtoZ,
    @TenantCredentials() tenant: TenantContext, @Req() req: Request,
  ): Promise<RollCallSheetResponseDto> {
    return this.rollCalls.save(schoolId, residenceId, date, session, dto, contextOf(tenant, req));
  }

  @Get('residential-roll-call-alerts')
  @RequirePermission({ resource: 'students', action: 'view' })
  @ResidenceWardenAccess()
  alerts(@Param('schoolId', ParseUUIDPipe) schoolId: string, @Query() query: RollCallAlertsQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<RollCallAlertsResponseDto> {
    return this.rollCalls.alerts(schoolId, query, contextOf(tenant, req));
  }
}
