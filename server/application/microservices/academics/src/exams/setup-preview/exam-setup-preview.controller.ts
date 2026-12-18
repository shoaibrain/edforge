import { Body, Controller, Get, HttpCode, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../../common/guards/permission.guard';
import type { RequestContext } from '../../common/entities';
import { ExamSetupPreviewService } from './exam-setup-preview.service';
import { ExamSetupPreviewDto, ExamSetupSchoolQueryDto } from './exam-setup-preview.dto';

/** #1865 — read-only exam setup preview and mark presets, behind `acadExamSetupPreview`. */
@Controller('academics/exam-setup')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ExamSetupPreviewController {
  constructor(private readonly service: ExamSetupPreviewService) {}

  /** GET /academics/exam-setup/presets?schoolId= — the archetype's mark presets, pass marks resolved. */
  @Get('presets')
  @RequirePermission({ resource: 'exams', action: 'view' })
  presets(@Query() q: ExamSetupSchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.service.presets(q.schoolId, contextOf(t, req));
  }

  /** POST /academics/exam-setup/preview — what creating this exam would make; writes nothing. */
  @Post('preview')
  @HttpCode(200)
  @RequirePermission({ resource: 'exams', action: 'create' })
  preview(@Body() dto: ExamSetupPreviewDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.service.preview(dto, contextOf(t, req));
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
