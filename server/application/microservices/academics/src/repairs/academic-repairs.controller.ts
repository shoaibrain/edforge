import { BadRequestException, Body, Controller, HttpCode, Logger, Post, Query, Req, UseGuards } from '@nestjs/common';
import { z } from 'zod';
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
  type RepairTakenMarkersDto,
  type AcademicRepairResultDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import {
  RepairDuplicatesDtoZ,
  RepairExamScoreDuplicatesDtoZ,
  RepairExamScoreStudentsDtoZ,
  RepairGradeMismatchDtoZ,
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

  /**
   * POST /academics/repairs/section-counters, and with `?action=taken-markers`
   * the attendance taken-marker repair (#1666): the API has no resource nodes
   * to spare, so the second repair rides this one.
   */
  @Post('section-counters')
  @HttpCode(200)
  @UseGuards(PermissionGuard, TenantAdminOnlyGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(z.union([repairSectionCountersSchema, repairTakenMarkersSchema]), 'repairs.sectionCounters')
  sectionCounters(
    @Query('action') action: string | undefined,
    @Body() body: unknown,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<AcademicRepairResultDto> {
    this.logger.log(`POST /academics/repairs/section-counters — action=${action ?? 'section-counters'}`);
    if (action === 'taken-markers') return this.repairs.takenMarkers(parseRepairBody(repairTakenMarkersSchema.strict(), body) as RepairTakenMarkersDto, contextOf(tenant, req));
    if (action !== undefined) throw new BadRequestException({ code: 'INVALID_ACTION', message: 'action must be taken-markers, or omitted' });
    return this.repairs.sectionCounters(parseRepairBody(repairSectionCountersSchema, body), contextOf(tenant, req));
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

function parseRepairBody<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid repair request', errors: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
  return parsed.data;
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
