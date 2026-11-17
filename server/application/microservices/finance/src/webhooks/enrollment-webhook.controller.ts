/**
 * Enrollment Webhook Controller
 *
 * Handles enrollment lifecycle events from the academics service:
 * - EnrollmentCompleted → delegates to EnrollmentBillingService
 * - StudentWithdrawn → delegates to EnrollmentBillingService
 *
 * Protected by InternalApiKeyGuard (service-to-service auth).
 */

import {
  Controller,
  Post,
  Body,
  Req,
  UseGuards,
  Logger,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { InternalApiKeyGuard } from '../common/guards/internal-api-key.guard';
import { FinanceInternalClaimTenantGuard } from '../common/guards/internal-claim-tenant.guard';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, type TenantContext } from '@app/auth';
import { EnrollmentBillingService } from './enrollment-billing.service';
import type { RequestContext } from '../common/entities/base.entity';

// ============================================================================
// EVENT SCHEMAS
// ============================================================================

const enrollmentCompletedSchema = z.object({
  tenantId: z.string().min(1),
  studentId: z.string().min(1),
  schoolId: z.string().min(1),
  academicYearId: z.string().min(1),
  gradeLevel: z.string().min(1),
  studentName: z.string().optional(),
  userId: z.string().optional(),
  jwtToken: z.string().optional(),
  // MVP fields — optional for deployment ordering safety (finance may deploy before academics)
  enrollmentId: z.string().optional(),
  // Accepts both academics ('new') and finance ('new_admission') enum values.
  // Normalized to 'new_admission' in the handler before passing to billing service.
  enrollmentType: z.enum(['new', 'new_admission', 'transfer', 'returning', 're_enrollment']).optional(),
  enrollmentDate: z.string().optional(),
  termStartDate: z.string().optional(),
  termEndDate: z.string().optional(),
  entrySource: z.enum(['admission', 'transfer', 'import']).optional(),
});

const studentWithdrawnSchema = z.object({
  /** Optional cross-check only: the tenant comes from the verified JWT (CORE-1.B12). */
  tenantId: z.string().min(1).optional(),
  studentId: z.string().min(1),
  schoolId: z.string().min(1),
  userId: z.string().optional(),
  jwtToken: z.string().optional(),
});

type EnrollmentCompletedEvent = z.infer<typeof enrollmentCompletedSchema>;
type StudentWithdrawnEvent = z.infer<typeof studentWithdrawnSchema>;

@Controller('internal/webhooks')
@UseGuards(InternalApiKeyGuard, FinanceInternalClaimTenantGuard)
export class EnrollmentWebhookController {
  private readonly logger = new Logger(EnrollmentWebhookController.name);

  constructor(
    private readonly enrollmentBillingService: EnrollmentBillingService,
  ) {}

  @Post('enrollment-completed')
  async handleEnrollmentCompleted(@Body() body: unknown, @Req() req: Request): Promise<{
    accountId: string;
    invoiceId?: string;
    feeCount: number;
  }> {
    const parsed = enrollmentCompletedSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const event = parsed.data;

    // JWT is sent as Authorization header by academics httpClient (by design).
    // Fall back to body field for future direct callers.
    const authHeader = (req.headers['authorization'] as string) || '';
    const jwtToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : (event.jwtToken || '');
    const jwtSource = authHeader.startsWith('Bearer ') ? 'header' : (event.jwtToken ? 'body' : 'none');

    // Normalize academics enum ('new') → finance enum ('new_admission').
    // The two services use different enum values for the same concept.
    // Finance fee-structure.entity.ts uses 'new_admission'; academics enrollment.schema.ts uses 'new'.
    if (event.enrollmentType === 'new') {
      (event as any).enrollmentType = 'new_admission';
    }

    // Normalize grade level to uppercase to prevent case-sensitivity mismatches
    // (e.g., 'pk' → 'PK'). ORDERED_GRADES in shared-types uses uppercase.
    if (event.gradeLevel) {
      (event as any).gradeLevel = event.gradeLevel.toUpperCase();
    }

    const context: RequestContext = {
      tenantId: event.tenantId,
      userId: event.userId || 'system',
      email: '',
      jwtToken,
      role: 'TenantAdmin',
      schoolId: event.schoolId,
    };

    this.logger.log({
      action: 'enrollment_webhook.received',
      studentId: event.studentId,
      schoolId: event.schoolId,
      enrollmentId: event.enrollmentId,
      jwtSource,
      jwtPresent: !!jwtToken,
    });

    return this.enrollmentBillingService.handleEnrollment(
      {
        tenantId: event.tenantId,
        schoolId: event.schoolId,
        studentId: event.studentId,
        gradeLevel: event.gradeLevel,
        enrollmentDate: event.enrollmentDate || new Date().toISOString().split('T')[0],
        academicYearId: event.academicYearId,
        studentName: event.studentName,
        enrollmentId: event.enrollmentId,
        enrollmentType: event.enrollmentType,
        termStartDate: event.termStartDate,
        termEndDate: event.termEndDate,
        entrySource: event.entrySource,
      },
      context,
    );
  }

  @Post('student-withdrawn')
  @UseGuards(JwtAuthGuard)
  async handleStudentWithdrawn(
    @Body() body: unknown,
    @Req() req: Request,
    @TenantCredentials() tenant: TenantContext,
  ): Promise<{
    cancelledCount: number;
    skippedCount: number;
  }> {
    const parsed = studentWithdrawnSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const event = parsed.data;

    // The cancellation runs as TenantAdmin, so the tenant must not come from
    // the body: any holder of the internal key could otherwise cancel another
    // tenant's invoices (SEC-15 / XM-06). It comes from the caller's verified
    // JWT; a body tenantId that disagrees is refused.
    if (event.tenantId && event.tenantId !== tenant.tenantId) {
      this.logger.warn({ action: 'withdrawal_webhook.tenant_mismatch', studentId: event.studentId, schoolId: event.schoolId });
      throw new ForbiddenException('Webhook tenant does not match the authenticated tenant');
    }

    const authHeader = (req.headers['authorization'] as string) || '';
    const jwtToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';

    const context: RequestContext = {
      tenantId: tenant.tenantId,
      userId: tenant.userId || event.userId || 'system',
      email: '',
      jwtToken,
      role: 'TenantAdmin',
      schoolId: event.schoolId,
    };

    this.logger.log({
      action: 'withdrawal_webhook.received',
      studentId: event.studentId,
      schoolId: event.schoolId,
    });

    return this.enrollmentBillingService.handleWithdrawal(
      event.schoolId,
      event.studentId,
      context,
    );
  }
}
