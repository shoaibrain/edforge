import { Body, Controller, Get, Logger, Param, Post, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, RequirePermission } from '@app/auth';
import { createSiblingDismissalSchema, type SiblingDismissalListDto, type SiblingDismissalResponseDto } from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { CreateSiblingDismissalDtoZ } from '../common/dto/zod-dtos';
import { StrictBody } from '../common/dto/strict-body';
import type { RequestContext } from '../common/entities';
import { FamilyGroupsFlagGuard } from './family-groups-flag.guard';
import { FamiliesStaffOnlyGuard } from './families-staff-only.guard';
import { SiblingDismissalsService } from './sibling-dismissals';

/** ACAD-6.B05 (#1261.5) — sibling suggestions a school marked "not a family". */
@Controller('academics/schools/:schoolId/sibling-dismissals')
@UseGuards(JwtAuthGuard, FamilyGroupsFlagGuard)
export class SiblingDismissalsController {
  private readonly logger = new Logger(SiblingDismissalsController.name);

  constructor(private readonly dismissals: SiblingDismissalsService) {}

  /** POST /academics/schools/:schoolId/sibling-dismissals */
  @Post()
  @UseGuards(PermissionGuard, FamiliesStaffOnlyGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(createSiblingDismissalSchema, 'siblingDismissals.create')
  async dismiss(
    @Param('schoolId') schoolId: string,
    @Body() dto: CreateSiblingDismissalDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SiblingDismissalResponseDto> {
    this.logger.log(`POST /academics/schools/${schoolId}/sibling-dismissals — students=${dto.studentIds.length}`);
    return this.dismissals.dismiss(schoolId, dto, contextOf(tenant, req));
  }

  /** GET /academics/schools/:schoolId/sibling-dismissals */
  @Get()
  @UseGuards(PermissionGuard, FamiliesStaffOnlyGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async list(
    @Param('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SiblingDismissalListDto> {
    this.logger.log(`GET /academics/schools/${schoolId}/sibling-dismissals`);
    return this.dismissals.list(schoolId, contextOf(tenant, req));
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
