import { Body, Controller, Get, Logger, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { updateAbsenceAutoNoticeSchema, type AbsenceAutoNoticeDto } from '@aibrains/shared-types';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { StrictBody } from '../../common/dto/strict-body';
import { MessagingSchoolQueryDtoZ, UpdateAbsenceAutoNoticeDtoZ } from '../../common/dto/zod-dtos';
import type { RequestContext } from '../../common/entities';
import { AbsenceAutoNoticeSettingsService } from './absence-auto-notice-settings.service';

/** #2498 — whether families are told of an absence automatically after the register is saved, and when. */
@Controller('messages/absence-notices')
@UseGuards(JwtAuthGuard)
export class AbsenceAutoNoticeController {
  private readonly logger = new Logger(AbsenceAutoNoticeController.name);

  constructor(private readonly settings: AbsenceAutoNoticeSettingsService) {}

  /** GET /messages/absence-notices/settings?schoolId= — read by Take attendance, so anyone who takes attendance can read it. */
  @Get('settings')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'view' })
  async getSettings(@Query() q: MessagingSchoolQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<AbsenceAutoNoticeDto> {
    return this.settings.get(q.schoolId, contextOf(tenant, req));
  }

  /** PUT /messages/absence-notices/settings?schoolId= */
  @Put('settings')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(updateAbsenceAutoNoticeSchema, 'messages.absenceNotices.settings.update')
  async updateSettings(@Query() q: MessagingSchoolQueryDtoZ, @Body() dto: UpdateAbsenceAutoNoticeDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<AbsenceAutoNoticeDto> {
    this.logger.log(`PUT /messages/absence-notices/settings — schoolId=${q.schoolId} enabled=${dto.enabled}`);
    return this.settings.update(q.schoolId, dto, contextOf(tenant, req));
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
