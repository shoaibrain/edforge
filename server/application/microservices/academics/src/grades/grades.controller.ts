/**
 * Grades Controller
 *
 * REST endpoints for grade recording, retrieval, and finalization.
 * All endpoints require authentication (JwtAuthGuard) and resource-level
 * permissions (PermissionGuard) based on the user's role at the target school.
 */

import {
  assessmentRefSchema, bulkFinalizeParamsSchema, bulkRecordGradeSchema, bulkUnfinalizeParamsSchema, recordAssignmentGradeSchema, updateAssessmentSchema,
  type AssessmentChangeResponseDto, type BulkUnfinalizeResponseDto,
} from '@aibrains/shared-types';
import { StrictBody } from '../common/dto/strict-body';
import { BulkFinalizeGradesDtoZ, BulkRecordGradeDtoZ, BulkUnfinalizeGradesDtoZ, RecordAssignmentGradeDtoZ, UpdateAssessmentDtoZ } from '../common/dto/zod-dtos';
import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import type { PaginatedResult } from '../common/entities/base.entity';
import { Request } from 'express';
import {
  GradesService,
  GradeOverviewResponse,
} from './grades.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { SectionStaffWrite } from '../common/decorators/section-staff-write.decorator';
import { RequestContext } from '../common/entities';
import { GradeResponseDto } from '../common/mappers/grade.mapper';

@Controller('academics/grades')
@UseGuards(JwtAuthGuard)
export class GradesController {
  private readonly logger = new Logger(GradesController.name);

  constructor(private readonly gradesService: GradesService) {}

  /**
   * Record a single assignment grade
   * POST /academics/grades/record
   */
  @Post('record')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'grades', action: 'create' })
  @SectionStaffWrite()
  @StrictBody(recordAssignmentGradeSchema, 'grades.record')
  async recordGrade(
    @Body() dto: RecordAssignmentGradeDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<GradeResponseDto> {
    this.logger.log(`POST /academics/grades/record — bodyKeys=${Object.keys(dto).join(',')}`);
    const context = this.buildContext(tenant, req);
    return this.gradesService.recordAssignmentGrade(dto, context);
  }

  /**
   * Record grades for multiple students on one assignment
   * POST /academics/grades/record/bulk
   */
  @Post('record/bulk')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'grades', action: 'create' })
  @SectionStaffWrite()
  @StrictBody(bulkRecordGradeSchema, 'grades.recordBulk')
  async recordBulkGrades(
    @Body() dto: BulkRecordGradeDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<{ recorded: number; errors: { studentId: string; error: string }[] }> {
    this.logger.log(`POST /academics/grades/record/bulk — bodyKeys=${Object.keys(dto).join(',')}`);
    const context = this.buildContext(tenant, req);
    return this.gradesService.recordBulkGrades(dto, context);
  }

  /**
   * Get a grade by student, course, and term
   * GET /academics/grades?studentId=xxx&courseId=xxx&termId=xxx&schoolId=xxx
   */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'grades', action: 'view' })
  async getGrade(
    @Query('studentId') studentId: string,
    @Query('courseId') courseId: string,
    @Query('termId') termId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<GradeResponseDto> {
    this.logger.log(`GET /academics/grades — studentId=${studentId} courseId=${courseId} termId=${termId} schoolId=${schoolId}`);
    const context = this.buildContext(tenant, req);
    return this.gradesService.getGrade(studentId, courseId, termId, context, schoolId);
  }

  /**
   * Get aggregated grade overview for a school
   * GET /academics/grades/overview?schoolId=xxx&academicYearId=xxx&termId=xxx
   */
  @Get('overview')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'grades', action: 'view' })
  async getGradeOverview(
    @Query('schoolId') schoolId: string,
    @Query('academicYearId') academicYearId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('termId') termId?: string,
  ): Promise<GradeOverviewResponse> {
    this.logger.log(`GET /academics/grades/overview — schoolId=${schoolId} academicYearId=${academicYearId}`);
    if (!schoolId || !academicYearId) {
      throw new BadRequestException('schoolId and academicYearId are required');
    }
    if (termId !== undefined && (typeof termId !== 'string' || !termId.trim())) {
      throw new BadRequestException('termId must be a non-empty string');
    }
    const context = this.buildContext(tenant, req);
    return this.gradesService.getGradeOverview(schoolId, academicYearId, context, termId?.trim());
  }

  /**
   * Get all grades for a section, optionally filtered by term
   * GET /academics/grades/section/:sectionId?schoolId=xxx&termId=xxx
   */
  @Get('section/:sectionId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'grades', action: 'view' })
  async getSectionGrades(
    @Param('sectionId') sectionId: string,
    @Query('schoolId') schoolId: string,
    @Query('termId') termId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ): Promise<GradeResponseDto[] | PaginatedResult<GradeResponseDto>> {
    this.logger.log(`GET /academics/grades/section/${sectionId} — schoolId=${schoolId} termId=${termId || '[none]'}`);
    const context = this.buildContext(tenant, req);
    if (limit !== undefined || cursor !== undefined) {
      const pageSize = limit === undefined ? 50 : Number(limit);
      if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) {
        throw new BadRequestException('limit must be an integer between 1 and 500');
      }
      return this.gradesService.listSectionGrades(sectionId, schoolId, context, termId || undefined, { limit: pageSize, cursor });
    }
    return this.gradesService.getSectionGrades(sectionId, schoolId, context, termId || undefined);
  }

  /**
   * Bulk-finalize all grades for a section in a term
   * POST /academics/grades/finalize/bulk
   */
  @Post('finalize/bulk')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'grades', action: 'edit' })
  @StrictBody(bulkFinalizeParamsSchema, 'grades.finalizeBulk')
  async bulkFinalizeGrades(
    @Body() body: BulkFinalizeGradesDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<{
    finalized: number;
    alreadyFinalized: number;
    errors: Array<{ studentId: string; courseId: string; error: string }>;
  }> {
    this.logger.log(`POST /academics/grades/finalize/bulk — sectionId=${body.sectionId} termId=${body.termId} schoolId=${body.schoolId}`);
    if (!body.sectionId || !body.termId || !body.schoolId) {
      throw new BadRequestException('sectionId, termId, and schoolId are required');
    }
    const context = this.buildContext(tenant, req);
    return this.gradesService.bulkFinalizeGrades(
      body.sectionId,
      body.termId,
      body.schoolId,
      context,
    );
  }

  /**
   * Reopen a classroom's finalized grades for a term (ACAD-4.B04), audited
   * POST /academics/grades/unfinalize/bulk
   */
  @Post('unfinalize/bulk')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'grades', action: 'edit' })
  @StrictBody(bulkUnfinalizeParamsSchema, 'grades.unfinalizeBulk')
  async bulkUnfinalizeGrades(
    @Body() body: BulkUnfinalizeGradesDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<BulkUnfinalizeResponseDto> {
    this.logger.log(`POST /academics/grades/unfinalize/bulk — sectionId=${body.sectionId} termId=${body.termId} schoolId=${body.schoolId}`);
    if (!body.sectionId || !body.termId || !body.schoolId) {
      throw new BadRequestException('sectionId, termId, and schoolId are required');
    }
    const context = this.buildContext(tenant, req);
    return this.gradesService.bulkUnfinalizeGrades(body.sectionId, body.termId, body.schoolId, context, body.reason);
  }

  /**
   * Rename an assessment or change its points or due date after marks exist (ACAD-4.B03), audited
   * PATCH /academics/grades/assessments/:assignmentId
   */
  @Patch('assessments/:assignmentId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'grades', action: 'edit' })
  @SectionStaffWrite()
  @StrictBody(updateAssessmentSchema, 'grades.updateAssessment')
  async updateAssessment(
    @Param('assignmentId') assignmentId: string,
    @Body() body: UpdateAssessmentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<AssessmentChangeResponseDto> {
    this.logger.log(`PATCH /academics/grades/assessments/${assignmentId} — sectionId=${body.sectionId} termId=${body.termId} bodyKeys=${Object.keys(body).join(',')}`);
    return this.gradesService.updateAssessment(assignmentId, body, this.buildContext(tenant, req));
  }

  /**
   * Delete an assessment and its marks in a classroom term (ACAD-4.B03), audited
   * DELETE /academics/grades/assessments/:assignmentId?schoolId&sectionId&courseId&termId
   */
  @Delete('assessments/:assignmentId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'grades', action: 'edit' })
  @SectionStaffWrite()
  async deleteAssessment(
    @Param('assignmentId') assignmentId: string,
    @Query() query: Record<string, string>,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<AssessmentChangeResponseDto> {
    this.logger.log(`DELETE /academics/grades/assessments/${assignmentId} — sectionId=${query.sectionId} termId=${query.termId}`);
    const ref = assessmentRefSchema.safeParse(query);
    if (!ref.success) {
      throw new BadRequestException({
        code: 'ASSESSMENT_REF_REQUIRED', message: 'schoolId, sectionId, courseId and termId are required.',
        meta: { fields: [...new Set(ref.error.issues.map((i) => i.path.join('.')))] },
      });
    }
    return this.gradesService.deleteAssessment(assignmentId, ref.data, this.buildContext(tenant, req));
  }

  /**
   * Finalize a grade (prevent further changes)
   * PATCH /academics/grades/:gradeId/finalize?schoolId=xxx
   *
   * gradeId format: studentId:courseId:termId (colon-separated composite)
   * schoolId must be provided as query param for permission checking.
   */
  @Patch(':gradeId/finalize')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'grades', action: 'edit' })
  async finalizeGrade(
    @Param('gradeId') gradeId: string,
    @Query('schoolId') _schoolId: string, // extracted by PermissionGuard, not used in handler
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<GradeResponseDto> {
    this.logger.log(`PATCH /academics/grades/${gradeId}/finalize — schoolId=${_schoolId}`);
    const context = this.buildContext(tenant, req);
    const [studentId, courseId, termId] = gradeId.split(':');
    if (!studentId || !courseId || !termId) {
      throw new BadRequestException('gradeId must be in format studentId:courseId:termId');
    }
    return this.gradesService.finalizeGrade(studentId, courseId, termId, context);
  }

  private buildContext(tenant: TenantContext, req: Request): RequestContext {
    return {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      emailVerified: tenant.emailVerified,
      role: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
      sectionStaffGrant: (req as Request & { sectionStaffGrant?: string }).sectionStaffGrant,
    };
  }
}
