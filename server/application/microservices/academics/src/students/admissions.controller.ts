import { Body, Controller, Logger, Param, Post, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, RequirePermission } from '@app/auth';
import { admissionSchema, type AdmissionResponseDto } from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { AdmissionDtoZ } from '../common/dto/zod-dtos';
import { StrictBody } from '../common/dto/strict-body';
import type { RequestContext } from '../common/entities';
import { StudentWriteSchoolGuard } from './student-write-school.guard';
import { AdmissionsService } from './admissions.service';

/** ACAD-5.B08 (#1259) — admit a student, with the year's enrollment and the family, in one call. */
@Controller('academics/schools/:schoolId/years/:yearId/admissions')
@UseGuards(JwtAuthGuard)
export class AdmissionsController {
  private readonly logger = new Logger(AdmissionsController.name);

  constructor(private readonly admissions: AdmissionsService) {}

  /** POST /academics/schools/:schoolId/years/:yearId/admissions */
  @Post()
  @UseGuards(PermissionGuard, StudentWriteSchoolGuard)
  @RequirePermission({ resource: 'students', action: 'create' })
  @StrictBody(admissionSchema, 'admissions.create')
  async admit(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @Body() dto: AdmissionDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<AdmissionResponseDto> {
    this.logger.log(`POST /academics/schools/${schoolId}/years/${yearId}/admissions — ${dto.reEnrollStudentId ? 're-enroll' : 'new'} family=${dto.family ? 'yes' : 'no'}`);
    const context: RequestContext = {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      emailVerified: tenant.emailVerified,
      role: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
      schoolId,
    };
    return this.admissions.admit(schoolId, yearId, dto, context);
  }
}
