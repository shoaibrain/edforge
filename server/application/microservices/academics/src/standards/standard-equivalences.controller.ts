import { Body, Controller, Delete, Get, HttpCode, Logger, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import {
  createLearningStandardEquivalenceSchema,
  type LearningStandardEquivalenceListDto,
  type LearningStandardEquivalenceResponseDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import { CreateLearningStandardEquivalenceDtoZ, StandardsSchoolQueryDtoZ } from '../common/dto/zod-dtos';
import { StandardEquivalencesService } from './standard-equivalences.service';
import { contextOf } from './standards-common';

/** ACAD-8.B07 (#1255.7) — crosswalks between frameworks (Ed-Fi LearningStandardEquivalenceAssociation). */
@Controller('academics/learning-standards/:learningStandardId/equivalences')
@UseGuards(JwtAuthGuard)
export class StandardEquivalencesController {
  private readonly logger = new Logger(StandardEquivalencesController.name);

  constructor(private readonly equivalences: StandardEquivalencesService) {}

  /** GET /academics/learning-standards/:learningStandardId/equivalences?schoolId= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'view' })
  async list(@Param('learningStandardId') id: string, @Query() query: StandardsSchoolQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<LearningStandardEquivalenceListDto> {
    return this.equivalences.list(query.schoolId, id, contextOf(tenant, req));
  }

  /** POST /academics/learning-standards/:learningStandardId/equivalences?schoolId= */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'edit' })
  @StrictBody(createLearningStandardEquivalenceSchema, 'learning-standards.equivalences.create')
  async create(
    @Param('learningStandardId') id: string,
    @Query() query: StandardsSchoolQueryDtoZ,
    @Body() dto: CreateLearningStandardEquivalenceDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<LearningStandardEquivalenceResponseDto> {
    this.logger.log(`POST /academics/learning-standards/${id}/equivalences — schoolId=${query.schoolId}`);
    return this.equivalences.create(query.schoolId, id, dto, contextOf(tenant, req));
  }

  /** DELETE /academics/learning-standards/:learningStandardId/equivalences/:targetLearningStandardId?schoolId= */
  @Delete(':targetLearningStandardId')
  @HttpCode(204)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'courses', action: 'edit' })
  async remove(
    @Param('learningStandardId') id: string,
    @Param('targetLearningStandardId') targetId: string,
    @Query() query: StandardsSchoolQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<void> {
    this.logger.log(`DELETE /academics/learning-standards/${id}/equivalences/${targetId} — schoolId=${query.schoolId}`);
    await this.equivalences.remove(query.schoolId, id, targetId, contextOf(tenant, req));
  }
}
