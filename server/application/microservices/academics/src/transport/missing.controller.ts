import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { createZodDto, ZodValidationPipe } from 'nestjs-zod';
import { closeMissingSchema, missingListQuerySchema, raiseMissingSchema } from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import type { RequestContext } from '../common/entities';
import { MissingService } from './missing.service';

class RaiseMissingBody extends createZodDto(raiseMissingSchema) {}
class CloseMissingBody extends createZodDto(closeMissingSchema) {}
class MissingListQuery extends createZodDto(missingListQuerySchema) {}

/** #2434 — Missing cases, behind `acadTransportMissing`. The service narrows who may act. */
@Controller('academics/transport/missing')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class MissingController {
  constructor(private readonly missing: MissingService) {}

  @Post()
  @RequirePermission({ resource: 'transport', action: 'edit' })
  raise(@Body(ZodValidationPipe) dto: RaiseMissingBody, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.missing.raise(dto, contextOf(t, req));
  }

  @Post(':caseId/close')
  @HttpCode(200)
  @RequirePermission({ resource: 'transport', action: 'edit' })
  close(@Param('caseId', ParseUUIDPipe) caseId: string, @Body(ZodValidationPipe) dto: CloseMissingBody, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.missing.close(caseId, dto, contextOf(t, req));
  }

  @Get()
  @RequirePermission({ resource: 'transport', action: 'view' })
  list(@Query(ZodValidationPipe) q: MissingListQuery, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.missing.list(q.schoolId, q.status, contextOf(t, req));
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
