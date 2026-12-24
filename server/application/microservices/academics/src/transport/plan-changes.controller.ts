import { Body, Controller, Delete, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { createZodDto } from 'nestjs-zod';
import { busSchoolQuerySchema, createPlanChangeSchema } from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import type { RequestContext } from '../common/entities';
import { PlanChangesService } from './plan-changes.service';

class CreatePlanChangeBody extends createZodDto(createPlanChangeSchema) {}
class PlanChangeSchoolQuery extends createZodDto(busSchoolQuerySchema) {}

/**
 * #2432 — a child is not riding some bus trips, behind
 * `acadTransportPlanChanges`. `students:view`, then the service allows a
 * guardian of the child or a school leader.
 */
@Controller('academics/transport/students/:studentId/plan-changes')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PlanChangesController {
  constructor(private readonly plans: PlanChangesService) {}

  @Post()
  @RequirePermission({ resource: 'students', action: 'view' })
  create(@Param('studentId', ParseUUIDPipe) studentId: string, @Body() dto: CreatePlanChangeBody, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.plans.create(studentId, dto, contextOf(t, req));
  }

  @Delete(':changeId')
  @HttpCode(204)
  @RequirePermission({ resource: 'students', action: 'view' })
  cancel(@Param('studentId', ParseUUIDPipe) studentId: string, @Param('changeId', ParseUUIDPipe) changeId: string, @Query() q: PlanChangeSchoolQuery, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.plans.cancel(q.schoolId, studentId, changeId, contextOf(t, req));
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
