import { Body, Controller, Get, HttpCode, Logger, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import {
  sendStaffMessageSchema,
  updateMessagingSettingsSchema,
  type MessageInboxDto,
  type MessagingSettingsDto,
  type StaffMessageSendDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { StrictBody } from '../common/dto/strict-body';
import { MessageInboxQueryDtoZ, MessagingSchoolQueryDtoZ, SendStaffMessageDtoZ, UpdateMessagingSettingsDtoZ } from '../common/dto/zod-dtos';
import type { RequestContext } from '../common/entities';
import { StaffMessagesService } from './staff-messages.service';

/** ACAD-9.B01 (#1251.1) — messages to classroom staff, the staff inbox and the school's messaging choices. */
@Controller('messages')
@UseGuards(JwtAuthGuard)
export class MessagesController {
  private readonly logger = new Logger(MessagesController.name);

  constructor(private readonly staffMessages: StaffMessagesService) {}

  /** POST /messages/staff */
  @Post('staff')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  @StrictBody(sendStaffMessageSchema, 'messages.staff.send')
  async sendToStaff(@Body() dto: SendStaffMessageDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<StaffMessageSendDto> {
    this.logger.log(`POST /messages/staff — schoolId=${dto.schoolId} sections=${dto.sectionIds.length} dryRun=${dto.dryRun === true}`);
    return this.staffMessages.send(dto, contextOf(tenant, req));
  }

  /** GET /messages/staff/:sendId?schoolId= */
  @Get('staff/:sendId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  async getStaffSend(@Param('sendId') sendId: string, @Query() q: MessagingSchoolQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<StaffMessageSendDto> {
    return this.staffMessages.get(q.schoolId, sendId, contextOf(tenant, req));
  }

  /** GET /messages/inbox?schoolId=&cursor= */
  @Get('inbox')
  @UseGuards(PermissionGuard, AcademicAggregatesStaffOnlyGuard)
  @RequirePermission({ resource: 'scheduling', action: 'view' })
  async inbox(@Query() q: MessageInboxQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<MessageInboxDto> {
    return this.staffMessages.inbox(q, contextOf(tenant, req));
  }

  /** GET /messages/settings?schoolId= */
  @Get('settings')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  async getSettings(@Query() q: MessagingSchoolQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<MessagingSettingsDto> {
    return this.staffMessages.settings(q.schoolId, contextOf(tenant, req));
  }

  /** PUT /messages/settings?schoolId= */
  @Put('settings')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  @StrictBody(updateMessagingSettingsSchema, 'messages.settings.update')
  async updateSettings(@Query() q: MessagingSchoolQueryDtoZ, @Body() dto: UpdateMessagingSettingsDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<MessagingSettingsDto> {
    this.logger.log(`PUT /messages/settings — schoolId=${q.schoolId}`);
    return this.staffMessages.updateSettings(q.schoolId, dto, contextOf(tenant, req));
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
