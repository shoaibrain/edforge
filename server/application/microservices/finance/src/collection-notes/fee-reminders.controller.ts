import { BadRequestException, Body, Controller, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { z } from 'zod';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { FinanceFlagGuard } from '../common/flags/finance-flag.guard';
import { buildRequestContext } from '../common/entities/base.entity';
import { FeeRemindersService, type FeeReminderResponse } from './fee-reminders.service';

export const FEE_REMINDER_MAX_ACCOUNTS = 100;

export const sendFeeRemindersSchema = z.object({
  studentIds: z.array(z.string().uuid()).min(1).max(FEE_REMINDER_MAX_ACCOUNTS),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{8,100}$/),
}).strict();

/**
 * #2359 — send a fee reminder to one family or many. TenantAdmin, Principal
 * or Accountant: a reminder is a money job, so the vice principal, admitted
 * by FinanceStaffGuard as finance staff, gets 403 FEE_REMINDER_NOT_ALLOWED
 * from the service (FEE_REMINDER_SENDER_ROLES).
 */
@Controller('finance/schools/:schoolId/fee-reminders')
@UseGuards(JwtAuthGuard, FinanceFlagGuard('finRemindSend'))
export class FeeRemindersController {
  constructor(private readonly reminders: FeeRemindersService) {}

  @Post()
  @HttpCode(200)
  @UseGuards(PermissionGuard, FinanceStaffGuard)
  @RequirePermission({ resource: 'billing', action: 'view', schoolIdParam: 'schoolId' })
  async send(
    @Param('schoolId') schoolId: string,
    @Body() body: unknown,
    @TenantCredentials() tenant: any,
    @Req() req: Request,
  ): Promise<FeeReminderResponse> {
    const parsed = sendFeeRemindersSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'FEE_REMINDER_INVALID', message: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') });
    }
    return this.reminders.send(schoolId, parsed.data.studentIds, parsed.data.idempotencyKey, buildRequestContext(tenant, req, schoolId));
  }
}
