import { Body, Controller, Get, HttpCode, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { markWhatsappSchema, type WhatsappDoneListDto, type WhatsappQueueDto } from '@aibrains/shared-types';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { AbsenceQueueAccess } from '../../common/decorators/absence-queue-access.decorator';
import { StrictBody } from '../../common/dto/strict-body';
import { MarkWhatsappDtoZ, WhatsappDoneQueryDtoZ, WhatsappQueueQueryDtoZ } from '../../common/dto/zod-dtos';
import type { RequestContext } from '../../common/entities';
import { WhatsappQueueFlagGuard } from './whatsapp-queue-flag.guard';
import { WhatsappQueueService } from './whatsapp-queue.service';

/** #1798 — the WhatsApp "next family" tap queue: staff only, the school's own queue. */
@Controller('messages/whatsapp')
@UseGuards(JwtAuthGuard, WhatsappQueueFlagGuard, PermissionGuard)
@RequirePermission({ resource: 'students', action: 'edit' })
export class WhatsappQueueController {
  constructor(private readonly queue: WhatsappQueueService) {}

  /** GET /messages/whatsapp/queue?schoolId=&limit= */
  @Get('queue')
  @AbsenceQueueAccess(['Staff', 'Teacher'])
  list(@Query() q: WhatsappQueueQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<WhatsappQueueDto> {
    return this.queue.list(q.schoolId, q.limit, contextOf(tenant, req));
  }

  /** GET /messages/whatsapp/queue/done?schoolId=&cursor= — families already marked today, newest first. */
  @Get('queue/done')
  @AbsenceQueueAccess(['Staff', 'Teacher'])
  done(@Query() q: WhatsappDoneQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<WhatsappDoneListDto> {
    return this.queue.done(q.schoolId, q.cursor, contextOf(tenant, req));
  }

  /** POST /messages/whatsapp/queue/mark — what staff did with one family: `opened` or `skipped`. */
  @Post('queue/mark')
  @HttpCode(200)
  @AbsenceQueueAccess(['Staff'])
  @StrictBody(markWhatsappSchema, 'messages.whatsapp.queue.mark')
  mark(@Body() dto: MarkWhatsappDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<{ status: 'opened' | 'skipped'; alreadyDone: boolean }> {
    return this.queue.mark(dto, contextOf(tenant, req));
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
