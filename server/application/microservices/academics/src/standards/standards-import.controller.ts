import { Body, Controller, HttpCode, Logger, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { learningStandardImportSchema, type LearningStandardImportResponseDto } from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import { LearningStandardImportDtoZ, StandardsSchoolQueryDtoZ } from '../common/dto/zod-dtos';
import { StandardsImportService } from './standards-import.service';
import { contextOf } from './standards-common';

/** ACAD-8.B03 (#1255.3) — import a framework's standards (JSON or CSV). */
@Controller('academics/content-standards/:contentStandardId/import')
@UseGuards(JwtAuthGuard)
export class StandardsImportController {
  private readonly logger = new Logger(StandardsImportController.name);

  constructor(private readonly imports: StandardsImportService) {}

  /** POST /academics/content-standards/:contentStandardId/import?schoolId= */
  @Post()
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'create' })
  @StrictBody(learningStandardImportSchema, 'content-standards.import')
  async import(
    @Param('contentStandardId') contentStandardId: string,
    @Query() query: StandardsSchoolQueryDtoZ,
    @Body() dto: LearningStandardImportDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<LearningStandardImportResponseDto> {
    this.logger.log(`POST /academics/content-standards/${contentStandardId}/import — schoolId=${query.schoolId} format=${dto.format} dryRun=${dto.dryRun === true}`);
    return this.imports.import(query.schoolId, contentStandardId, dto, contextOf(tenant, req));
  }
}
