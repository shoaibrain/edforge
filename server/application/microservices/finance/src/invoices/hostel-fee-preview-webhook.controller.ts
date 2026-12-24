/**
 * #2391 — academics asks for a boarder's hostel fee preview for one billing
 * period. Service-to-service: the internal key plus the operator's verified
 * JWT, which names the tenant. Academics decides who may ask (wardens of the
 * student's residence, the administration); this route only computes.
 */
import { BadRequestException, Body, Controller, HttpCode, HttpStatus, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import type { HostelFeePreviewResponseDto } from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, type TenantContext } from '@app/auth';
import { InternalApiKeyGuard } from '../common/guards/internal-api-key.guard';
import { FinanceInternalClaimTenantGuard } from '../common/guards/internal-claim-tenant.guard';
import type { RequestContext } from '../common/entities/base.entity';
import { HostelFeePreviewService, type HostelFeePreviewInput } from './hostel-fee-preview.service';

export const hostelFeePreviewWebhookSchema = z.object({
  schoolId: z.string().uuid(),
  studentId: z.string().uuid(),
  academicYear: z.string().trim().min(1).max(50),
  billingPeriod: z.string().trim().min(1).max(50),
});

@Controller('internal/webhooks')
@UseGuards(InternalApiKeyGuard, FinanceInternalClaimTenantGuard, JwtAuthGuard)
export class HostelFeePreviewWebhookController {
  constructor(private readonly previews: HostelFeePreviewService) {}

  @Post('hostel-fee-preview')
  @HttpCode(HttpStatus.OK)
  preview(@Body() body: unknown, @Req() req: Request, @TenantCredentials() tenant: TenantContext): Promise<HostelFeePreviewResponseDto> {
    const parsed = hostelFeePreviewWebhookSchema.safeParse(body);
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
    const { schoolId, ...input } = parsed.data;
    return this.previews.preview(schoolId, input as HostelFeePreviewInput, context);
  }
}
