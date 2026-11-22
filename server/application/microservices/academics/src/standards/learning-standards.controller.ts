import { Body, Controller, Get, Logger, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import {
  createLearningStandardSchema,
  updateLearningStandardSchema,
  type LearningStandardListDto,
  type LearningStandardResponseDto,
  type StandardsCoverageResponseDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { StrictBody } from '../common/dto/strict-body';
import { CreateLearningStandardDtoZ, LearningStandardsQueryDtoZ, StandardsCoverageQueryDtoZ, StandardsSchoolQueryDtoZ, UpdateLearningStandardDtoZ } from '../common/dto/zod-dtos';
import { LearningStandardsService } from './learning-standards.service';
import { StandardsCoverageService } from './standards-coverage.service';
import { contextOf } from './standards-common';

/** ACAD-8.B02 (#1255.2) — a school's learning standards (Ed-Fi LearningStandard). */
@Controller('academics/learning-standards')
@UseGuards(JwtAuthGuard)
export class LearningStandardsController {
  private readonly logger = new Logger(LearningStandardsController.name);

  constructor(private readonly standards: LearningStandardsService, private readonly coverageService: StandardsCoverageService) {}

  /** GET /academics/learning-standards?schoolId=&contentStandardId=&gradeLevel=&academicSubjectDescriptor=&parentLearningStandardId= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'view' })
  async list(@Query() query: LearningStandardsQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<LearningStandardListDto> {
    this.logger.log(`GET /academics/learning-standards — schoolId=${query.schoolId}`);
    return this.standards.list(query, contextOf(tenant, req));
  }

  /** POST /academics/learning-standards?schoolId= */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'create' })
  @StrictBody(createLearningStandardSchema, 'learning-standards.create')
  async create(@Query() query: StandardsSchoolQueryDtoZ, @Body() dto: CreateLearningStandardDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<LearningStandardResponseDto> {
    this.logger.log(`POST /academics/learning-standards — schoolId=${query.schoolId}`);
    return this.standards.create(query.schoolId, dto, contextOf(tenant, req));
  }

  /**
   * GET /academics/learning-standards/coverage?schoolId=&academicYearId=&courseId=&gradeLevel=
   * (ACAD-8.B06). Declared before `:learningStandardId`, which would match it.
   */
  @Get('coverage')
  @UseGuards(PermissionGuard, AcademicAggregatesStaffOnlyGuard)
  @RequirePermission({ resource: 'courses', action: 'view' })
  async coverage(@Query() query: StandardsCoverageQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<StandardsCoverageResponseDto> {
    this.logger.log(`GET /academics/learning-standards/coverage — schoolId=${query.schoolId} academicYearId=${query.academicYearId}`);
    return this.coverageService.coverage(query, contextOf(tenant, req));
  }

  /** GET /academics/learning-standards/:learningStandardId?schoolId= */
  @Get(':learningStandardId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'view' })
  async get(@Param('learningStandardId') id: string, @Query() query: StandardsSchoolQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<LearningStandardResponseDto> {
    return this.standards.get(query.schoolId, id, contextOf(tenant, req));
  }

  /** PATCH /academics/learning-standards/:learningStandardId?schoolId= */
  @Patch(':learningStandardId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'edit' })
  @StrictBody(updateLearningStandardSchema, 'learning-standards.update')
  async update(
    @Param('learningStandardId') id: string,
    @Query() query: StandardsSchoolQueryDtoZ,
    @Body() dto: UpdateLearningStandardDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<LearningStandardResponseDto> {
    this.logger.log(`PATCH /academics/learning-standards/${id} — schoolId=${query.schoolId}`);
    return this.standards.update(query.schoolId, id, dto, contextOf(tenant, req));
  }
}
