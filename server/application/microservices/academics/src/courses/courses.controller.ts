/**
 * Courses Controller - Course catalog management endpoints
 *
 * Ed-Fi Alignment: Maps to Ed-Fi Course resource operations.
 */

import { createCourseSchema, updateCourseSchema, validateCourseRequestSchema } from '@aibrains/shared-types';
import { StrictBody } from '../common/dto/strict-body';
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
  HttpCode,
  HttpStatus,
  Logger,
  BadRequestException,
} from '@nestjs/common';
import { recordIamFailure } from '@app/common-utils';
import { Request } from 'express';
import { ZodValidationPipe } from 'nestjs-zod';
import { CoursesService } from './courses.service';
import { CourseRulesService } from './course-rules.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import {
  CourseResponseDto,
  CourseWriteResponseDto,
  CourseCodeAvailabilityResponseDto,
  CourseImpactResponseDto,
  CourseUsageResponseDto,
  ValidateCourseResponseDto,
  type ValidateCourseRequestDto,
} from '@aibrains/shared-types';
import {
  CreateCourseDtoZ,
  UpdateCourseDtoZ,
  CourseCodeAvailabilityQueryDtoZ,
  CourseUsageQueryDtoZ,
} from '../common/dto/zod-dtos';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { RequestContext } from '../common/entities';

interface CourseListResponseDto {
  items: CourseResponseDto[];
  lastEvaluatedKey?: string;
  hasMore: boolean;
  partial?: boolean;
  /** Matching courses across every page; first page only. */
  total?: number;
}

@Controller('academics/courses')
@UseGuards(JwtAuthGuard)
export class CoursesController {
  private readonly logger = new Logger(CoursesController.name);

  constructor(
    private readonly coursesService: CoursesService,
    private readonly courseRules: CourseRulesService,
  ) {}

  /**
   * Create a new course
   * POST /academics/courses
   */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'create' })
  @StrictBody(createCourseSchema, 'courses.create')
  async createCourse(
    @Body() dto: CreateCourseDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<CourseWriteResponseDto> {
    this.logger.log(`POST /academics/courses — bodyKeys=${Object.keys(dto).join(',')}`);
    const context = this.buildContext(tenant, req);
    return this.coursesService.createCourse(dto, context);
  }

  /**
   * List courses for a school
   * GET /academics/courses?schoolId=xxx
   */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'view' })
  async listCourses(
    @Query('schoolId') schoolId: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @Query('subjectArea') subjectArea: string,
    @Query('courseType') courseType: string,
    @Query('isActive') isActive: string,
    @Query('departmentId') departmentId: string,
    @Query('search') search: string,
    @Query('gradeLevel') gradeLevel: string,
    @Query('academicSubject') academicSubject: string,
    @Query('curriculumRef') curriculumRef: string,
    @Query('archived') archived: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<CourseListResponseDto> {
    this.logger.log(`GET /academics/courses — schoolId=${schoolId} subjectArea=${subjectArea || '[none]'} courseType=${courseType || '[none]'} isActive=${isActive || '[none]'} departmentId=${departmentId || '[none]'} search=${search || '[none]'} gradeLevel=${gradeLevel || '[none]'} academicSubject=${academicSubject || '[none]'} curriculumRef=${curriculumRef || '[none]'} limit=${limit || '50'} cursor=${cursor ? '[provided]' : '[none]'}`);
    const context = this.buildContext(tenant, req);

    const result = await this.coursesService.listCourses(
      schoolId,
      context,
      limit ? parseInt(limit, 10) : 50,
      cursor,
      {
        subjectArea,
        courseType,
        isActive: isActive !== undefined ? isActive === 'true' : undefined,
        departmentId,
        searchTerm: search,
        gradeLevel,
        academicSubject,
        curriculumRef,
        archived: archived === 'true' || archived === 'any' ? archived : undefined,
      },
    );

    return {
      items: result.items,
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
      ...(result.partial && { partial: true }),
      ...(result.total !== undefined && { total: result.total }),
    };
  }

  /**
   * Dry run of create or update: every rule, errors and warnings, no write.
   * POST /academics/courses/validate
   */
  @Post('validate')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'view' })
  @StrictBody(validateCourseRequestSchema, 'courses.validate')
  async validateCourse(
    // A union body: createZodDto can't make a class of it, so the pipe takes the schema.
    @Body(new ZodValidationPipe(validateCourseRequestSchema)) body: ValidateCourseRequestDto,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ValidateCourseResponseDto> {
    this.logger.log(`POST /academics/courses/validate — mode=${body.mode} bodyKeys=${Object.keys(body.course).join(',')}`);
    const authorizedSchool = req.params?.schoolId || req.query?.schoolId;
    if (authorizedSchool !== undefined && authorizedSchool !== body.schoolId) {
      recordIamFailure('SchoolBindingViolation', 'academics', { route: 'courses.validate', reason: 'SCHOOL_MISMATCH' });
      throw new BadRequestException({
        code: 'SCHOOL_MISMATCH',
        message: 'The body schoolId does not match the school this request is authorised for',
      });
    }
    const context = this.buildContext(tenant, req);
    if (body.mode === 'create') {
      return this.courseRules.evaluate(
        { mode: 'create', schoolId: body.schoolId, draft: body.course, includeWarnings: true },
        context,
      );
    }
    const existing = await this.coursesService.getCourseEntity(body.courseId, body.schoolId, context);
    return this.courseRules.evaluate(
      { mode: 'update', schoolId: body.schoolId, draft: body.course, existing, includeWarnings: true },
      context,
    );
  }

  /**
   * Whether a course code is free in a school, with a suggestion when not.
   * GET /academics/courses/code-availability?schoolId=xxx&code=yyy
   * Declared before GET :id so the path is not read as a course id.
   */
  @Get('code-availability')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'view' })
  async getCodeAvailability(
    @Query() query: CourseCodeAvailabilityQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<CourseCodeAvailabilityResponseDto> {
    this.logger.log(`GET /academics/courses/code-availability — schoolId=${query.schoolId} code=${query.code}`);
    return this.courseRules.codeAvailability(query.schoolId, query.code, this.buildContext(tenant, req));
  }

  /**
   * Per course for a year: offerings, active sections, teachers, enrolled students.
   * GET /academics/courses/usage?schoolId=xxx&academicYearId=yyy
   * School-wide figures, so a staff role at the school is required too.
   */
  @Get('usage')
  @UseGuards(PermissionGuard, AcademicAggregatesStaffOnlyGuard)
  @RequirePermission({ resource: 'courses', action: 'view' })
  async getCourseUsage(
    @Query() query: CourseUsageQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<CourseUsageResponseDto> {
    this.logger.log(`GET /academics/courses/usage — schoolId=${query.schoolId} academicYearId=${query.academicYearId}`);
    return this.courseRules.usage(query.schoolId, query.academicYearId, this.buildContext(tenant, req));
  }

  /**
   * What an edit would touch: active sections, by grade, exams, timetable.
   * GET /academics/courses/:id/impact?schoolId=xxx
   */
  @Get(':id/impact')
  @UseGuards(PermissionGuard, AcademicAggregatesStaffOnlyGuard)
  @RequirePermission({ resource: 'courses', action: 'view' })
  async getCourseImpact(
    @Param('id') courseId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<CourseImpactResponseDto> {
    this.logger.log(`GET /academics/courses/${courseId}/impact — schoolId=${schoolId}`);
    return this.courseRules.impact(courseId, schoolId, this.buildContext(tenant, req));
  }

  /**
   * Get a course by ID
   * GET /academics/courses/:id?schoolId=xxx
   */
  @Get(':id')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'view' })
  async getCourse(
    @Param('id') courseId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<CourseResponseDto> {
    this.logger.log(`GET /academics/courses/${courseId} — schoolId=${schoolId}`);
    const context = this.buildContext(tenant, req);
    return this.coursesService.getCourse(courseId, schoolId, context);
  }

  /**
   * Update a course
   * PATCH /academics/courses/:id?schoolId=xxx
   */
  @Patch(':id')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'edit' })
  @StrictBody(updateCourseSchema, 'courses.update')
  async updateCourse(
    @Param('id') courseId: string,
    @Query('schoolId') schoolId: string,
    @Body() dto: UpdateCourseDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<CourseWriteResponseDto> {
    this.logger.log(`PATCH /academics/courses/${courseId} — schoolId=${schoolId} bodyKeys=${Object.keys(dto).join(',')}`);
    const context = this.buildContext(tenant, req);
    return this.coursesService.updateCourse(courseId, schoolId, dto, context);
  }

  /**
   * Soft-delete a course
   * DELETE /academics/courses/:id?schoolId=xxx
   */
  @Delete(':id')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'delete' })
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteCourse(
    @Param('id') courseId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<void> {
    this.logger.log(`DELETE /academics/courses/${courseId} — schoolId=${schoolId}`);
    const context = this.buildContext(tenant, req);
    return this.coursesService.deleteCourse(courseId, schoolId, context);
  }

  /**
   * Build request context from tenant credentials and request
   */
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
