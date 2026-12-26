import { Body, Controller, Get, Param, ParseUUIDPipe, Put, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { StrictBody } from '../common/dto/strict-body';
import { setHealthAlertSchema } from '@aibrains/shared-types';
import type { RequestContext } from '../common/entities';
import { PermissionGuard } from '../common/guards/permission.guard';
import { HealthAlertService } from './health-alert.service';
import { HealthAlertQueryDtoZ, SetHealthAlertDtoZ } from './health-alert.dto';

@Controller('academics')
@UseGuards(JwtAuthGuard)
export class HealthAlertController {
  constructor(private readonly alerts: HealthAlertService) {}

  /** No permission: bus crew hold none on students. The service returns only the students the caller looks after. */
  @Get('schools/:schoolId/health-alerts')
  list(@Param('schoolId', ParseUUIDPipe) schoolId: string, @Query() q: HealthAlertQueryDtoZ, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.alerts.list(schoolId, contextOf(t, req), q.studentId);
  }

  @Put('students/:studentId/health-alert')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'health-records', action: 'edit' })
  @StrictBody(setHealthAlertSchema, 'students.healthAlert')
  set(@Param('studentId', ParseUUIDPipe) studentId: string, @Body() body: SetHealthAlertDtoZ, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.alerts.set(studentId, body, contextOf(t, req));
  }
}

function contextOf(tenant: TenantContext, req: Request): RequestContext {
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
