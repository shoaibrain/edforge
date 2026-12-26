import { BadRequestException, Controller, Delete, Get, Param, Put, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, RequirePermission } from '@app/auth';
import type { ScoreShareListDto, SharedScoreListDto } from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { SectionStaffWrite } from '../common/decorators/section-staff-write.decorator';
import type { RequestContext } from '../common/entities';
import { ScoreSharesService } from './score-shares.service';

function required(values: Record<string, string | undefined>): void {
  const missing = Object.entries(values).filter(([, v]) => typeof v !== 'string' || !v.trim()).map(([k]) => k);
  if (missing.length) throw new BadRequestException(`${missing.join(' and ')} required`);
}

@Controller('academics/grades')
@UseGuards(JwtAuthGuard)
export class ScoreSharesController {
  constructor(private readonly shares: ScoreSharesService) {}

  @Get('shared-scores')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'grades', action: 'view' })
  async listSharedScores(
    @Query('schoolId') schoolId: string,
    @Query('studentId') studentId: string,
    @Query('academicYearId') academicYearId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SharedScoreListDto> {
    required({ schoolId, studentId, academicYearId });
    return this.shares.listForStudent(studentId, schoolId, academicYearId, this.buildContext(tenant, req));
  }

  @Get('section/:sectionId/shares')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'grades', action: 'view' })
  async listShares(
    @Param('sectionId') sectionId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ScoreShareListDto> {
    required({ schoolId });
    return this.shares.listForSection(sectionId, schoolId, this.buildContext(tenant, req));
  }

  @Put('section/:sectionId/shares/:assignmentId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'grades', action: 'edit' })
  @SectionStaffWrite()
  async share(
    @Param('sectionId') sectionId: string,
    @Param('assignmentId') assignmentId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ScoreShareListDto> {
    required({ schoolId });
    return this.shares.setShared(sectionId, assignmentId, schoolId, true, this.buildContext(tenant, req));
  }

  @Delete('section/:sectionId/shares/:assignmentId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'grades', action: 'edit' })
  @SectionStaffWrite()
  async unshare(
    @Param('sectionId') sectionId: string,
    @Param('assignmentId') assignmentId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ScoreShareListDto> {
    required({ schoolId });
    return this.shares.setShared(sectionId, assignmentId, schoolId, false, this.buildContext(tenant, req));
  }

  private buildContext(tenant: TenantContext, req: Request): RequestContext {
    return {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      emailVerified: tenant.emailVerified,
      role: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
      sectionStaffGrant: (req as Request & { sectionStaffGrant?: string }).sectionStaffGrant,
    };
  }
}
