import { Body, Controller, Get, HttpCode, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantContext, TenantCredentials } from '@app/auth';
import { markSystemMessageReadSchema, type SystemInboxDto } from '@aibrains/shared-types';
import { StrictBody } from '../../common/dto/strict-body';
import { MarkSystemMessageReadDtoZ, SystemInboxQueryDtoZ } from '../../common/dto/zod-dtos';
import type { RequestContext } from '../../common/entities';
import { SystemInboxService } from './system-inbox.service';
import { SystemMessagesFlagGuard } from './system-messages-flag.guard';

/**
 * #1798 — the caller's own system messages (bus alerts, nudges, reminders).
 * No permission resource: the inbox is the caller's own, picked from their
 * verified identity and role at the school, and a person with no role there
 * gets 403 from the data scope.
 */
@Controller('messages/system')
@UseGuards(JwtAuthGuard, SystemMessagesFlagGuard)
export class SystemInboxController {
  constructor(private readonly inbox: SystemInboxService) {}

  /** GET /messages/system/inbox?schoolId=&cursor= */
  @Get('inbox')
  async list(@Query() q: SystemInboxQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<SystemInboxDto> {
    return this.inbox.inbox(q, contextOf(tenant, req));
  }

  /** POST /messages/system/read */
  @Post('read')
  @HttpCode(200)
  @StrictBody(markSystemMessageReadSchema, 'messages.system.read')
  async read(@Body() dto: MarkSystemMessageReadDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<{ read: true }> {
    return this.inbox.markRead(dto, contextOf(tenant, req));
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
