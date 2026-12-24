import { BadRequestException, Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantContext, TenantCredentials } from '@app/auth';
import type { RequestContext } from '../../common/entities';
import { FeeRemindersFlagGuard } from './fee-reminders-flag.guard';
import { FeeReminderDeliveryService, feeReminderDeliverySchema, type FeeReminderDeliveryAnswer } from './fee-reminders.service';

/**
 * #2359 — finance asks for a recorded fee reminder to be delivered, by id,
 * under the sender's own token. The body is ids only (unknown fields: 400);
 * the figures are read from finance. No permission resource: the service
 * allows TenantAdmin, Principal and Accountant at the school only
 * (FEE_REMINDER_SENDERS), from their verified role there.
 */
@Controller('messages/fee-reminders')
@UseGuards(JwtAuthGuard, FeeRemindersFlagGuard)
export class FeeRemindersController {
  constructor(private readonly delivery: FeeReminderDeliveryService) {}

  /** POST /messages/fee-reminders */
  @Post()
  @HttpCode(200)
  async deliver(@Body() body: unknown, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<FeeReminderDeliveryAnswer> {
    const parsed = feeReminderDeliverySchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'FEE_REMINDER_INVALID', message: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') });
    }
    return this.delivery.deliver(parsed.data, contextOf(tenant, req));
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
