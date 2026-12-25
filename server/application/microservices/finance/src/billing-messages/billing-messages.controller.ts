import { BadRequestException, Body, Controller, Get, HttpCode, NotFoundException, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { z, type ZodError } from 'zod';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { FinanceFlagGuard } from '../common/flags/finance-flag.guard';
import { buildRequestContext } from '../common/entities/base.entity';
import type { BillingDocumentKind } from './billing-message-state';
import { BillingMessagesService, type BillingDocumentStatus, type BillingMessageForDelivery, type BillingSendResult } from './billing-messages.service';

export const BILLING_MESSAGE_MAX_ITEMS = 50;
const kind = z.enum(['invoice', 'receipt']);
const docId = z.string().min(1).max(64).regex(/^[A-Za-z0-9-]+$/);

export const sendBillingMessagesSchema = z.object({
  items: z.array(z.object({ kind, id: docId }).strict()).min(1).max(BILLING_MESSAGE_MAX_ITEMS),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{8,100}$/),
}).strict();

export const billingMessageStatusQuerySchema = z.object({
  kind,
  ids: z.string().transform((s) => [...new Set(s.split(',').map((x) => x.trim()).filter(Boolean))])
    .pipe(z.array(docId).min(1).max(BILLING_MESSAGE_MAX_ITEMS)),
}).strict();

/**
 * #2360 — invoice and receipt messages to families: send one or many on
 * request, and read whether each reached the family. Finance staff read; only
 * the principal, an accountant or an admin sends (BILLING_MESSAGE_SENDER_ROLES:
 * the vice principal never acts on money). Behind finDeliveryStatus.
 */
@Controller('finance/schools/:schoolId/billing-messages')
@UseGuards(JwtAuthGuard, FinanceFlagGuard('finDeliveryStatus'))
export class BillingMessagesController {
  constructor(private readonly billingMessages: BillingMessagesService) {}

  @Post()
  @HttpCode(200)
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async send(@Param('schoolId') schoolId: string, @Body() body: unknown, @TenantCredentials() tenant: any, @Req() req: Request): Promise<{ results: BillingSendResult[] }> {
    const parsed = sendBillingMessagesSchema.safeParse(body);
    if (!parsed.success) throw invalid(parsed.error);
    return this.billingMessages.send(schoolId, parsed.data.items as Array<{ kind: BillingDocumentKind; id: string }>, parsed.data.idempotencyKey, buildRequestContext(tenant, req, schoolId));
  }

  @Get()
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async status(@Param('schoolId') schoolId: string, @Query() query: unknown, @TenantCredentials() tenant: any, @Req() req: Request): Promise<{ items: BillingDocumentStatus[] }> {
    const parsed = billingMessageStatusQuerySchema.safeParse(query);
    if (!parsed.success) throw invalid(parsed.error);
    return this.billingMessages.status(schoolId, parsed.data.kind as BillingDocumentKind, parsed.data.ids, buildRequestContext(tenant, req, schoolId));
  }

  /**
   * GET /finance/schools/:schoolId/billing-messages/:kind/:id/:messageId —
   * academics messaging reads the number, amount and date of a recorded send
   * here, under the sender's token, so every figure in the family's message
   * comes from the ledger. 404 BILLING_MESSAGE_NOT_FOUND unless it is waiting to go.
   */
  @Get(':kind/:id/:messageId')
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async forDelivery(
    @Param('schoolId') schoolId: string,
    @Param('kind') kindParam: string,
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<BillingMessageForDelivery> {
    if (!kind.safeParse(kindParam).success || !docId.safeParse(id).success || !/^[0-9a-f]{32}$/.test(messageId)) {
      throw new NotFoundException({ code: 'BILLING_MESSAGE_NOT_FOUND', message: 'No invoice or receipt message waiting to be sent' });
    }
    return this.billingMessages.forDelivery(schoolId, kindParam as BillingDocumentKind, id, messageId, buildRequestContext(tenant, req, schoolId));
  }
}

function invalid(error: ZodError): BadRequestException {
  return new BadRequestException({ code: 'BILLING_MESSAGE_INVALID', message: error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') });
}
