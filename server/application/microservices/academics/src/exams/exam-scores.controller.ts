/**
 * ExamScores Controller — Sprint A.3.7 + A.3.9
 *
 * Sub-resource under /academics/exams/:examId/scores:
 *   POST   /academics/exams/:examId/scores                — record single score
 *   POST   /academics/exams/:examId/scores/bulk           — bulk write (A.3.9)
 *   GET    /academics/exams/:examId/scores                — list (school-scoped)
 *   GET    /academics/exams/:examId/scores/:scoreId       — get single
 *   PATCH  /academics/exams/:examId/scores/:scoreId       — update rawScore / componentScores
 *   DELETE /academics/exams/:examId/scores/:scoreId       — soft delete (B10)
 *
 * Every route takes `?schoolId` (the permission is checked at that school).
 * Writes need `exam-scores:enter`; a teacher's reach is their own course
 * sections' students (D1).
 *
 * @see docs/pilot-greenlight/a3-sprint-plan.md §4 A.3.7 + A.3.9
 */

import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  HttpCode,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
  Logger,
  BadRequestException,
} from '@nestjs/common';
import { Request } from 'express';
import { ExamScoresService } from './exam-scores.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import {
  ExamScoreResponseDto,
  BulkExamScoreResponseDto,
} from '@aibrains/shared-types';
import {
  CreateExamScoreDtoZ,
  UpdateExamScoreDtoZ,
  BulkExamScoreDtoZ,
} from '../common/dto/zod-dtos';
import { RequestContext } from '../common/entities';

interface ExamScoreListResponseDto {
  items: ExamScoreResponseDto[];
  lastEvaluatedKey?: string;
  hasMore: boolean;
}

@Controller('academics/exams/:examId/scores')
@UseGuards(JwtAuthGuard)
export class ExamScoresController {
  private readonly logger = new Logger(ExamScoresController.name);

  constructor(private readonly examScoresService: ExamScoresService) {}

  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'exam-scores', action: 'enter' })
  async recordScore(
    @Param('examId') examId: string,
    @Query('schoolId') schoolId: string,
    @Body() dto: CreateExamScoreDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ExamScoreResponseDto> {
    requireSchool(schoolId);
    this.logger.log(`POST /academics/exams/${examId}/scores — examCourseId=${dto.examCourseId} enrollmentId=${dto.enrollmentId} rawScore=${dto.rawScore}`);
    return this.examScoresService.recordScore(examId, schoolId, dto, this.buildContext(tenant, req));
  }

  @Post('bulk')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'exam-scores', action: 'enter' })
  async recordBulk(
    @Param('examId') examId: string,
    @Query('schoolId') schoolId: string,
    @Body() dto: BulkExamScoreDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<BulkExamScoreResponseDto> {
    requireSchool(schoolId);
    this.logger.log(`POST /academics/exams/${examId}/scores/bulk — schoolId=${schoolId} count=${dto.scores.length} correlationId=${dto.correlationId}`);
    return this.examScoresService.recordBulk(examId, schoolId, dto, this.buildContext(tenant, req));
  }

  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'exams', action: 'view' })
  async listScores(
    @Param('examId') examId: string,
    @Query('schoolId') schoolId: string,
    @Query('examCourseId') examCourseId: string,
    @Query('enrollmentId') enrollmentId: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ExamScoreListResponseDto> {
    requireSchool(schoolId);
    const parsedLimit = limit ? Math.max(1, Math.min(250, parseInt(limit, 10))) : 100;
    this.logger.log(`GET /academics/exams/${examId}/scores — schoolId=${schoolId} filters=${[examCourseId && 'examCourse', enrollmentId && 'enrollment'].filter(Boolean).join(',') || '[none]'}`);
    return this.examScoresService.listScoresInSchool(
      examId,
      schoolId,
      this.buildContext(tenant, req),
      {
        examCourseId: examCourseId || undefined,
        enrollmentId: enrollmentId || undefined,
      },
      parsedLimit,
      cursor || undefined,
    );
  }

  @Get(':scoreId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'exams', action: 'view' })
  async getScore(
    @Param('examId') examId: string,
    @Param('scoreId') scoreId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ExamScoreResponseDto> {
    requireSchool(schoolId);
    return this.examScoresService.getScore(examId, scoreId, schoolId, this.buildContext(tenant, req));
  }

  @Patch(':scoreId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'exam-scores', action: 'enter' })
  async updateScore(
    @Param('examId') examId: string,
    @Param('scoreId') scoreId: string,
    @Query('schoolId') schoolId: string,
    @Body() dto: UpdateExamScoreDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ExamScoreResponseDto> {
    requireSchool(schoolId);
    this.logger.log(`PATCH /academics/exams/${examId}/scores/${scoreId} — rawScore=${dto.rawScore}`);
    return this.examScoresService.updateScore(examId, scoreId, schoolId, dto, this.buildContext(tenant, req));
  }

  @Delete(':scoreId')
  @HttpCode(204)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'exam-scores', action: 'enter' })
  async deleteScore(
    @Param('examId') examId: string,
    @Param('scoreId') scoreId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<void> {
    requireSchool(schoolId);
    this.logger.log(`DELETE /academics/exams/${examId}/scores/${scoreId}`);
    // #2380 — `?expectedVersion=`, the version read; required while acadScoreSheets is on.
    const raw = req.query?.expectedVersion;
    const version = typeof raw === 'string' && raw ? Number(raw) : undefined;
    if (version !== undefined && (!Number.isInteger(version) || version < 1)) {
      throw new BadRequestException('expectedVersion must be a positive integer');
    }
    await this.examScoresService.deleteScore(examId, scoreId, schoolId, this.buildContext(tenant, req), version);
  }

  private buildContext(tenant: TenantContext, req: Request): RequestContext {
    return {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      emailVerified: tenant.emailVerified,
      role: tenant.globalRole,
      jwtToken: (req.headers.authorization || '').replace(/^Bearer\s+/i, ''),
    };
  }
}

function requireSchool(schoolId: string): void {
  if (!schoolId) {
    throw new BadRequestException('schoolId query parameter (?schoolId=) is required');
  }
}
