import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, RequirePermission } from '@app/auth';
import type { ClassworkDueListDto } from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import type { RequestContext } from '../common/entities';
import { ClassworkDueService } from './classwork-due.service';

@Controller('academics/classwork/due')
@UseGuards(JwtAuthGuard)
export class ClassworkDueController {
  constructor(private readonly service: ClassworkDueService) {}

  /** GET /academics/classwork/due?schoolId=&from=&to= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'classwork', action: 'view' })
  async due(
    @Query('schoolId') schoolId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ClassworkDueListDto> {
    const context: RequestContext = {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      role: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
    };
    return this.service.due(schoolId, from, to, context);
  }
}
