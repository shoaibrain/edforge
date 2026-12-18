/**
 * #1947 — academics sends the billing period of each student's stay in a
 * residence that has a hostel fee. Service-to-service: the internal key plus
 * the operator's verified JWT, which also names the tenant (never the body).
 */
import { BadRequestException, Body, Controller, HttpCode, HttpStatus, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, type TenantContext } from '@app/auth';
import { InternalApiKeyGuard } from '../common/guards/internal-api-key.guard';
import { FinanceInternalClaimTenantGuard } from '../common/guards/internal-claim-tenant.guard';
import type { RequestContext } from '../common/entities/base.entity';
import { FeeAssignmentsService, type ResidentialFeePeriodsInput } from './fee-assignments.service';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const residentialFeesSchema = z.object({
  schoolId: z.string().uuid(),
  /** Which opt-in fee the periods bill: a stay's hostel fee, or a rider's transport fee. */
  feeType: z.enum(['hostel', 'transport']).default('hostel'),
  /** Fees to confirm before a residence links them; nothing is written for these. */
  checkFeeStructureIds: z.array(z.string().uuid()).max(5).default([]),
  periods: z.array(z.object({
    /** The stay, or for a transport fee the rider's billing period: the source of this period. */
    residencyId: z.string().uuid(),
    studentId: z.string().uuid(),
    feeStructureId: z.string().uuid(),
    effectiveFrom: isoDate,
    /** The stay's last billed day; absent while the stay is live. */
    effectiveTo: isoDate.optional(),
  })).max(10).default([]),
}).refine((v) => v.checkFeeStructureIds.length + v.periods.length > 0, { message: 'Nothing to check or apply' });

@Controller('internal/webhooks')
@UseGuards(InternalApiKeyGuard, FinanceInternalClaimTenantGuard, JwtAuthGuard)
export class ResidentialFeesWebhookController {
  constructor(private readonly assignments: FeeAssignmentsService) {}

  @Post('residential-fees')
  @HttpCode(HttpStatus.OK)
  async apply(@Body() body: unknown, @Req() req: Request, @TenantCredentials() tenant: TenantContext): Promise<{ changed: number; unchanged: number }> {
    const parsed = residentialFeesSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten().fieldErrors);
    const authHeader = (req.headers['authorization'] as string) || '';
    const context: RequestContext = {
      tenantId: tenant.tenantId,
      userId: tenant.userId || 'system',
      email: '',
      jwtToken: authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '',
      role: 'TenantAdmin',
      schoolId: parsed.data.schoolId,
    };
    return this.assignments.applyStayPeriods(parsed.data.schoolId, parsed.data as ResidentialFeePeriodsInput, context);
  }
}
