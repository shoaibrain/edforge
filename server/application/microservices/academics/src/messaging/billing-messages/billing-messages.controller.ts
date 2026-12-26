import { BadRequestException, Body, Controller, Get, HttpCode, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import type { ZodError } from 'zod';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantContext, TenantCredentials } from '@app/auth';
import type { RequestContext } from '../../common/entities';
import { BillingMessagesFlagGuard } from './billing-messages-flag.guard';
import {
  BillingMessagesService, billingDeliveryQuerySchema, billingMessageSchema, billingPreviewSchema, type BillingMessageAnswer, type BillingPreview, type SendDelivery,
} from './billing-messages.service';

/**
 * #2360 — finance asks for a recorded invoice or receipt send to be
 * delivered, by id (unknown fields: 400; the figures are read from finance),
 * under the sender's own token, and reads back its delivery. No permission resource: the
 * service decides from the caller's verified role at the school: sending is
 * for BILLING_MESSAGE_SENDERS, reading delivery for BILLING_MESSAGE_STAFF.
 */
@Controller('messages/billing-documents')
@UseGuards(JwtAuthGuard, BillingMessagesFlagGuard)
export class BillingMessagesController {
  constructor(private readonly billing: BillingMessagesService) {}

  /** POST /messages/billing-documents */
  @Post()
  @HttpCode(200)
  async send(@Body() body: unknown, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<BillingMessageAnswer> {
    const parsed = billingMessageSchema.safeParse(body);
    if (!parsed.success) throw invalid(parsed.error);
    return this.billing.send(parsed.data, contextOf(tenant, req));
  }

  /** POST /messages/billing-documents/preview — #2671, sends nothing. */
  @Post('preview')
  @HttpCode(200)
  async preview(@Body() body: unknown, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<BillingPreview> {
    const parsed = billingPreviewSchema.safeParse(body);
    if (!parsed.success) throw invalid(parsed.error);
    return this.billing.preview(parsed.data, contextOf(tenant, req));
  }

  /** GET /messages/billing-documents/delivery?schoolId=&sendIds= */
  @Get('delivery')
  async delivery(@Query() query: unknown, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<{ items: SendDelivery[] }> {
    const parsed = billingDeliveryQuerySchema.safeParse(query);
    if (!parsed.success) throw invalid(parsed.error);
    return this.billing.delivery(parsed.data, contextOf(tenant, req));
  }
}

function invalid(error: ZodError): BadRequestException {
  return new BadRequestException({ code: 'BILLING_MESSAGE_INVALID', message: error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') });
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
