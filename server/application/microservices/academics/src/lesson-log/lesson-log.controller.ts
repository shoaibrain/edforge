import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import {
  createLessonSchema,
  reorderLessonPlanSchema,
  updateLessonSchema,
  type LessonCoverageDto,
  type LessonListDto,
  type LessonPlanDto,
  type LessonResponseDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { SectionStaffWrite } from '../common/decorators/section-staff-write.decorator';
import { StrictBody } from '../common/dto/strict-body';
import { CreateLessonDtoZ, LessonCoverageQueryDtoZ, LessonSchoolQueryDtoZ, ReorderLessonPlanDtoZ, UpdateLessonDtoZ } from '../common/dto/zod-dtos';
import type { RequestContext } from '../common/entities';
import { LessonLogService } from './lesson-log.service';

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

/**
 * #1779 — a classroom's lesson plan and syllabus-coverage log. Reads need
 * `classwork:view`; writes need `scheduling:create`/`scheduling:edit` or, as
 * for classwork, a place on the classroom's staff (`@SectionStaffWrite()`).
 * The service then limits reads to staff and writes to the classroom's
 * teachers and school leaders.
 */
@Controller('academics/sections/:sectionId/lessons')
@UseGuards(JwtAuthGuard)
export class LessonLogController {
  constructor(private readonly lessons: LessonLogService) {}

  /** GET /academics/sections/:sectionId/lessons?schoolId= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'classwork', action: 'view' })
  async list(
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @Query() q: LessonSchoolQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<LessonListDto> {
    return this.lessons.list(q.schoolId, sectionId, contextOf(tenant, req));
  }

  /** GET /academics/sections/:sectionId/lessons/plan?schoolId= (#2389) */
  @Get('plan')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'classwork', action: 'view' })
  async plan(
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @Query() q: LessonSchoolQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<LessonPlanDto> {
    return this.lessons.plan(q.schoolId, sectionId, contextOf(tenant, req));
  }

  /** PUT /academics/sections/:sectionId/lessons/order?schoolId= (#2389) */
  @Put('order')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  @SectionStaffWrite()
  @StrictBody(reorderLessonPlanSchema, 'lessons.reorder')
  async reorder(
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @Query() q: LessonSchoolQueryDtoZ,
    @Body() dto: ReorderLessonPlanDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<LessonPlanDto> {
    return this.lessons.reorder(q.schoolId, sectionId, dto, contextOf(tenant, req));
  }

  /** POST /academics/sections/:sectionId/lessons?schoolId= */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'create' })
  @SectionStaffWrite()
  @StrictBody(createLessonSchema, 'lessons.create')
  async create(
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @Query() q: LessonSchoolQueryDtoZ,
    @Body() dto: CreateLessonDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<LessonResponseDto> {
    return this.lessons.create(q.schoolId, sectionId, dto, contextOf(tenant, req));
  }

  /** PATCH /academics/sections/:sectionId/lessons/:lessonId?schoolId= */
  @Patch(':lessonId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  @SectionStaffWrite()
  @StrictBody(updateLessonSchema, 'lessons.update')
  async update(
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @Param('lessonId', ParseUUIDPipe) lessonId: string,
    @Query() q: LessonSchoolQueryDtoZ,
    @Body() dto: UpdateLessonDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<LessonResponseDto> {
    return this.lessons.update(q.schoolId, sectionId, lessonId, dto, contextOf(tenant, req));
  }

  /** DELETE /academics/sections/:sectionId/lessons/:lessonId?schoolId= */
  @Delete(':lessonId')
  @HttpCode(204)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  @SectionStaffWrite()
  async remove(
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @Param('lessonId', ParseUUIDPipe) lessonId: string,
    @Query() q: LessonSchoolQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<void> {
    await this.lessons.remove(q.schoolId, sectionId, lessonId, contextOf(tenant, req));
  }
}

/** #2389 — the leaders' coverage summary across classrooms; the service admits school leaders only. */
@Controller('academics/lesson-coverage')
@UseGuards(JwtAuthGuard)
export class LessonCoverageController {
  constructor(private readonly lessons: LessonLogService) {}

  /** GET /academics/lesson-coverage?schoolId=&academicYearId=&cursor=&limit= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'classwork', action: 'view' })
  async coverage(
    @Query() q: LessonCoverageQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<LessonCoverageDto> {
    return this.lessons.coverage(q.schoolId, q.academicYearId, contextOf(tenant, req), { cursor: q.cursor, limit: q.limit });
  }
}
