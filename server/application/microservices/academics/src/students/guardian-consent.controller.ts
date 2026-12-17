import { Body, Controller, Get, Logger, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { recordGuardianConsentSchema, type GuardianConsentListDto, type RecordGuardianConsentResponseDto } from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import { GuardianConsentQueryDtoZ, RecordGuardianConsentDtoZ } from '../common/dto/zod-dtos';
import type { RequestContext } from '../common/entities';
import { GuardianConsentService } from './guardian-consent.service';

/** #1976 — guardian consent records for a student: what each guardian granted or withdrew. */
@Controller('academics/students/:studentId')
@UseGuards(JwtAuthGuard)
export class GuardianConsentController {
  private readonly logger = new Logger(GuardianConsentController.name);

  constructor(private readonly consents: GuardianConsentService) {}

  /** GET /academics/students/:studentId/consents?schoolId=&guardianId= */
  @Get('consents')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async list(
    @Param('studentId') studentId: string,
    @Query() q: GuardianConsentQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<GuardianConsentListDto> {
    return this.consents.list(q.schoolId, studentId, contextOf(tenant, req), q.guardianId);
  }

  /** POST /academics/students/:studentId/guardians/:guardianId/consents?schoolId= */
  @Post('guardians/:guardianId/consents')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(recordGuardianConsentSchema, 'students.guardianConsents.record')
  async record(
    @Param('studentId') studentId: string,
    @Param('guardianId') guardianId: string,
    @Query() q: GuardianConsentQueryDtoZ,
    @Body() dto: RecordGuardianConsentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<RecordGuardianConsentResponseDto> {
    this.logger.log(`POST /academics/students/${studentId}/guardians/${guardianId}/consents — schoolId=${q.schoolId} type=${dto.consentType} status=${dto.status}`);
    return this.consents.record(q.schoolId, studentId, guardianId, dto, contextOf(tenant, req));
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
