/**
 * Enrollment types — INTERNAL service-to-service read for finance.
 *
 * Finance decides which fees a student is billed, and a fee can be limited to
 * enrollment types (a "New Admission Fee" bills new admissions only). The
 * enrollment type lives on the academics enrollment row, and the operator
 * route needs `enrollment:view`, which the Accountant billing role lacks — so
 * an Accountant's batch would silently fall back to billing everyone.
 *
 * Same pattern as identity's academic-years internal route: the caller
 * service is authenticated by `x-internal-api-key` (InternalApiKeyGuard) and
 * the operator permission gate is skipped. The forwarded operator JWT still
 * vends the tenant-scoped DDB credentials, so the key widens no tenant access.
 * Registered on API-B in `server/lib/tenant-api-additions.json`.
 */

import { Controller, Get, Param, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { EnrollmentService } from './enrollment.service';
import { InternalApiKeyGuard } from '../common/guards/internal-api-key.guard';
import { AcademicsInternalClaimTenantGuard } from '../common/guards/internal-claim-tenant.guard';
import { RequestContext } from '../common/entities';

@Controller('internal/schools/:schoolId/years/:yearId')
@UseGuards(InternalApiKeyGuard, AcademicsInternalClaimTenantGuard)
export class EnrollmentTypesInternalController {
  constructor(private readonly enrollmentService: EnrollmentService) {}

  @Get('enrollment-types')
  async listEnrollmentTypes(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @Query('cursor') cursor: string | undefined,
    @Req() req: Request,
  ) {
    return this.enrollmentService.listEnrollmentTypes(schoolId, yearId, this.buildContext(req), cursor || undefined);
  }

  @Get('students/:studentId/enrollment-type')
  async getEnrollmentType(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @Param('studentId') studentId: string,
    @Req() req: Request,
  ): Promise<{ studentId: string; enrollmentType: string | null; entryDate?: string; entrySource?: string }> {
    const enrollment = await this.enrollmentService.getEnrollmentType(
      schoolId,
      yearId,
      studentId,
      this.buildContext(req),
    );
    // Not enrolled is an answer, not a 404: the caller treats any 404 as the
    // route being absent (e.g. finance deployed before this code).
    if (!enrollment) return { studentId, enrollmentType: null };
    return { studentId, ...enrollment };
  }

  /**
   * No JwtAuthGuard here, so `@TenantCredentials()` is not populated; the
   * calling service forwards the operator identity as headers. Only tenantId
   * and the JWT are read downstream.
   */
  private buildContext(req: Request): RequestContext {
    const authHeader = (req.headers['authorization'] as string) || '';
    return {
      userId: (req.headers['x-user-id'] as string) || 'system',
      tenantId: (req.headers['x-tenant-id'] as string) || '',
      email: '',
      role: (req.headers['x-user-role'] as string) || '',
      jwtToken: authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '',
    };
  }
}
