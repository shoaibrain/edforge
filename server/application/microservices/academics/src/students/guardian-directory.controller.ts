import { Controller, Get, Logger, Param, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, RequirePermission } from '@app/auth';
import type { GuardianDirectoryPageDto } from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { GuardianDirectoryQueryDtoZ } from '../common/dto/zod-dtos';
import { RequestContext } from '../common/entities';
import { GuardianDirectoryService } from './guardian-directory';

/** CORE-11.B05 (GP-08) — the school's guardians, found by name, contact or child. */
@Controller('academics/schools/:schoolId/guardians')
@UseGuards(JwtAuthGuard)
export class GuardianDirectoryController {
  private readonly logger = new Logger(GuardianDirectoryController.name);

  constructor(private readonly directory: GuardianDirectoryService) {}

  /** GET /academics/schools/:schoolId/guardians?search=&linkStatus=&limit=&cursor= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async listGuardians(
    @Param('schoolId') schoolId: string,
    @Query() query: GuardianDirectoryQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<GuardianDirectoryPageDto> {
    this.logger.log(`GET /academics/schools/${schoolId}/guardians`);
    const context: RequestContext = {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      emailVerified: tenant.emailVerified,
      role: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
    };
    return this.directory.list(schoolId, query, context);
  }
}
