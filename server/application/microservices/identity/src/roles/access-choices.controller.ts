import { Body, Controller, Get, Param, Patch, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { createZodDto } from 'nestjs-zod';
import { RequireGlobalRole } from '../common/decorators/require-global-role.decorator';
import { GlobalRoleGuard } from '../common/guards/global-role.guard';
import { z } from 'zod';
import type { RequestContext } from '../common/entities';
import { AccessChoicesService, type AccessChoicesResponse } from './access-choices.service';

export class ChangeAccessChoicesDtoZ extends createZodDto(
  z.object({ version: z.number().int().min(0), answers: z.record(z.string(), z.string().nullable()) }).strict(),
) {}

/** Who can do what at a school. An admin changes; the principal also reads (held in the service). */
@Controller('schools/:schoolId/access-choices')
@UseGuards(JwtAuthGuard)
export class AccessChoicesController {
  constructor(private readonly choices: AccessChoicesService) {}

  @Get()
  get(@Param('schoolId') schoolId: string, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<AccessChoicesResponse> {
    return this.choices.get(schoolId, this.context(tenant, req));
  }

  @Patch()
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  change(
    @Param('schoolId') schoolId: string,
    @Body() dto: ChangeAccessChoicesDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<AccessChoicesResponse> {
    return this.choices.change(schoolId, dto.version, dto.answers, this.context(tenant, req));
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
