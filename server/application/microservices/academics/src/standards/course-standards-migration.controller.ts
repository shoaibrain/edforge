import { Body, Controller, HttpCode, Logger, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { courseStandardsMigrationSchema, type CourseStandardsMigrationResponseDto } from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import { CourseStandardsMigrationDtoZ, StandardsSchoolQueryDtoZ } from '../common/dto/zod-dtos';
import { CourseStandardsMigrationService } from './course-standards-migration.service';
import { contextOf } from './standards-common';

/** ACAD-8.B04 (#1255.4) — course standards from copied labels to catalogue ids. */
@Controller('academics/courses/standards/migrate')
@UseGuards(JwtAuthGuard)
export class CourseStandardsMigrationController {
  private readonly logger = new Logger(CourseStandardsMigrationController.name);

  constructor(private readonly migration: CourseStandardsMigrationService) {}

  /** POST /academics/courses/standards/migrate?schoolId= */
  @Post()
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'edit' })
  @StrictBody(courseStandardsMigrationSchema, 'courses.standards.migrate')
  async migrate(@Query() query: StandardsSchoolQueryDtoZ, @Body() dto: CourseStandardsMigrationDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<CourseStandardsMigrationResponseDto> {
    const dryRun = dto.confirm !== true;
    this.logger.log(`POST /academics/courses/standards/migrate — schoolId=${query.schoolId} dryRun=${dryRun} detail=${dto.detail === true}`);
    return this.migration.migrate(query.schoolId, dryRun, contextOf(tenant, req), dto.detail === true);
  }
}
