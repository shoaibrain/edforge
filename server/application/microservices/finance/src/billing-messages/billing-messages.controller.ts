import { BadRequestException, Body, Controller, Get, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { z, type ZodError } from 'zod';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { FinanceFlagGuard } from '../common/flags/finance-flag.guard';
import { buildRequestContext } from '../common/entities/base.entity';
import type { BillingDocumentKind } from './billing-message-state';
import { BillingMessagesService, type BillingDocumentStatus, type BillingSendResult } from './billing-messages.service';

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
 * request, and read whether each reached the family. Finance staff only (no
 * money moves, so the vice principal may). Behind finDeliveryStatus.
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
}

function invalid(error: ZodError): BadRequestException {
  return new BadRequestException({ code: 'BILLING_MESSAGE_INVALID', message: error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') });
}
