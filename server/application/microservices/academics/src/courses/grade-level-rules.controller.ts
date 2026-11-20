import { Body, Controller, Get, Logger, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import {
  setLocalSubjectReplacementSchema,
  type GradeLevelRulesResponseDto,
  type UnplacedStudentsResponseDto,
} from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { StrictBody } from '../common/dto/strict-body';
import { GradeLevelRulesQueryDtoZ, SetLocalSubjectReplacementDtoZ, UnplacedStudentsQueryDtoZ } from '../common/dto/zod-dtos';
import { RequestContext } from '../common/entities';
import { GradeLevelRulesService } from './grade-level-rules.service';

/** ACAD-2.B08 (#1256.1, #1256.2): the archetype's curriculum rules for a school. */
@Controller('academics/grade-level-rules')
@UseGuards(JwtAuthGuard)
export class GradeLevelRulesController {
  private readonly logger = new Logger(GradeLevelRulesController.name);

  constructor(private readonly rules: GradeLevelRulesService) {}

  /** GET /academics/grade-level-rules?schoolId=xxx */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'view' })
  async getRules(
    @Query() query: GradeLevelRulesQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<GradeLevelRulesResponseDto> {
    this.logger.log(`GET /academics/grade-level-rules — schoolId=${query.schoolId}`);
    return this.rules.getRules(query.schoolId, this.buildContext(tenant, req));
  }

  /**
   * GET /academics/grade-level-rules/unplaced-students?schoolId=xxx&academicYearId=yyy
   * A staff view of the school's grades, so a staff role at the school is required too.
   */
  @Get('unplaced-students')
  @UseGuards(PermissionGuard, AcademicAggregatesStaffOnlyGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async getUnplacedStudents(
    @Query() query: UnplacedStudentsQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<UnplacedStudentsResponseDto> {
    this.logger.log(`GET /academics/grade-level-rules/unplaced-students — schoolId=${query.schoolId} academicYearId=${query.academicYearId}`);
    return this.rules.unplacedStudents(query.schoolId, query.academicYearId, this.buildContext(tenant, req));
  }

  /** PUT /academics/grade-level-rules/local-subject?schoolId=xxx */
  @Put('local-subject')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'edit' })
  @StrictBody(setLocalSubjectReplacementSchema, 'grade-level-rules.local-subject')
  async setLocalSubject(
    @Query() query: GradeLevelRulesQueryDtoZ,
    @Body() dto: SetLocalSubjectReplacementDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<GradeLevelRulesResponseDto> {
    this.logger.log(`PUT /academics/grade-level-rules/local-subject — schoolId=${query.schoolId} cleared=${dto.replacedBy === null}`);
    return this.rules.setLocalSubjectReplacement(query.schoolId, dto, this.buildContext(tenant, req));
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
    };
  }
}
