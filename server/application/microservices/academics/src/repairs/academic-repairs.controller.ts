import { Body, Controller, HttpCode, Logger, Post, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import {
  repairDuplicatesSchema,
  repairExamScoreDuplicatesSchema,
  repairExamScoreStudentsSchema,
  repairGradeMismatchSchema,
  repairSectionCountersSchema,
  repairTakenMarkersSchema,
  type AcademicRepairResultDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import {
  RepairDuplicatesDtoZ,
  RepairExamScoreDuplicatesDtoZ,
  RepairExamScoreStudentsDtoZ,
  RepairGradeMismatchDtoZ,
  RepairSectionCountersDtoZ,
  RepairTakenMarkersDtoZ,
} from '../common/dto/zod-dtos';
import type { RequestContext } from '../common/entities';
import { AcademicRepairsService } from './academic-repairs.service';
import { TenantAdminOnlyGuard } from './tenant-admin-only.guard';

/** ACAD-10.B03 — owner-approved repairs; a dry run unless `apply` and `confirm`. */
@Controller('academics/repairs')
@UseGuards(JwtAuthGuard)
export class AcademicRepairsController {
  private readonly logger = new Logger(AcademicRepairsController.name);

  constructor(private readonly repairs: AcademicRepairsService) {}

  /** POST /academics/repairs/section-counters */
  @Post('section-counters')
  @HttpCode(200)
  @UseGuards(PermissionGuard, TenantAdminOnlyGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(repairSectionCountersSchema, 'repairs.sectionCounters')
  sectionCounters(@Body() dto: RepairSectionCountersDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<AcademicRepairResultDto> {
    this.logger.log(`POST /academics/repairs/section-counters — apply=${dto.apply === true}`);
    return this.repairs.sectionCounters(dto, contextOf(tenant, req));
  }

  /** POST /academics/repairs/taken-markers */
  @Post('taken-markers')
  @HttpCode(200)
  @UseGuards(PermissionGuard, TenantAdminOnlyGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(repairTakenMarkersSchema, 'repairs.takenMarkers')
  takenMarkers(@Body() dto: RepairTakenMarkersDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<AcademicRepairResultDto> {
    this.logger.log(`POST /academics/repairs/taken-markers — apply=${dto.apply === true}`);
    return this.repairs.takenMarkers(dto, contextOf(tenant, req));
  }

  /** POST /academics/repairs/grade-mismatch */
  @Post('grade-mismatch')
  @HttpCode(200)
  @UseGuards(PermissionGuard, TenantAdminOnlyGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(repairGradeMismatchSchema, 'repairs.gradeMismatch')
  gradeMismatch(@Body() dto: RepairGradeMismatchDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<AcademicRepairResultDto> {
    this.logger.log(`POST /academics/repairs/grade-mismatch — apply=${dto.apply === true}`);
    return this.repairs.gradeMismatch(dto, contextOf(tenant, req));
  }

  /** POST /academics/repairs/duplicates */
  @Post('duplicates')
  @HttpCode(200)
  @UseGuards(PermissionGuard, TenantAdminOnlyGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(repairDuplicatesSchema, 'repairs.duplicates')
  duplicates(@Body() dto: RepairDuplicatesDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<AcademicRepairResultDto> {
    this.logger.log(`POST /academics/repairs/duplicates — apply=${dto.apply === true}`);
    return this.repairs.duplicates(dto, contextOf(tenant, req));
  }

  /** POST /academics/repairs/exam-score-students */
  @Post('exam-score-students')
  @HttpCode(200)
  @UseGuards(PermissionGuard, TenantAdminOnlyGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(repairExamScoreStudentsSchema, 'repairs.examScoreStudents')
  examScoreStudents(@Body() dto: RepairExamScoreStudentsDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<AcademicRepairResultDto> {
    this.logger.log(`POST /academics/repairs/exam-score-students — apply=${dto.apply === true}`);
    return this.repairs.examScoreStudents(dto, contextOf(tenant, req));
  }

  /** POST /academics/repairs/exam-score-duplicates */
  @Post('exam-score-duplicates')
  @HttpCode(200)
  @UseGuards(PermissionGuard, TenantAdminOnlyGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(repairExamScoreDuplicatesSchema, 'repairs.examScoreDuplicates')
  examScoreDuplicates(@Body() dto: RepairExamScoreDuplicatesDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<AcademicRepairResultDto> {
    this.logger.log(`POST /academics/repairs/exam-score-duplicates — apply=${dto.apply === true}`);
    return this.repairs.examScoreDuplicates(dto, contextOf(tenant, req));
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
