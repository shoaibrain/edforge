/**
 * Internal Academic Years Controller (B2 / CF-07)
 *
 * Service-to-service endpoint protected by JwtAuthGuard + InternalApiKeyGuard.
 * Called exclusively by academics EnrollmentService.closeAcademicYearEnrollments
 * to stamp `enrollmentsClosedAt` on an academic year so clients cannot forge it
 * through the public PUT /schools/:schoolId/academic-years/:yearId route.
 */

import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import { InternalApiKeyGuard } from '../common/guards/internal-api-key.guard';
import { AcademicYearsService } from './academic-years.service';
import type { AcademicYearResponseDto } from '@aibrains/shared-types';
import type { RequestContext } from '../common/entities';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Controller('internal/academic-years')
@UseGuards(JwtAuthGuard, InternalApiKeyGuard)
export class InternalAcademicYearsController {
  constructor(private readonly academicYearsService: AcademicYearsService) {}

  /**
   * POST /internal/academic-years/:yearId/enrollments-closed
   */
  @Post(':yearId/enrollments-closed')
  @HttpCode(HttpStatus.OK)
  async markEnrollmentsClosed(
    @Param('yearId') yearId: string,
    @Body() body: { schoolId?: string; closedAt?: string },
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<AcademicYearResponseDto> {
    if (!body?.schoolId || typeof body.schoolId !== 'string' || !UUID_RE.test(body.schoolId)) {
      throw new BadRequestException({
        code: 'INVALID_SCHOOL_ID',
        errorCode: 'INVALID_SCHOOL_ID',
        message: 'A valid schoolId UUID is required.',
      });
    }
    if (body.closedAt !== undefined && (typeof body.closedAt !== 'string' || Number.isNaN(Date.parse(body.closedAt)))) {
      throw new BadRequestException({
        code: 'INVALID_CLOSED_AT',
        errorCode: 'INVALID_CLOSED_AT',
        message: 'closedAt must be a valid ISO timestamp.',
      });
    }
    const closedAt = body.closedAt ?? new Date().toISOString();

    const context: RequestContext = {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      globalRole: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
    };

    return this.academicYearsService.markEnrollmentsClosed(
      body.schoolId,
      yearId,
      closedAt,
      context,
    );
  }
}
