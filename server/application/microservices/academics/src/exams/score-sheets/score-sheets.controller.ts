/**
 * #2380 — score sheets, change requests and mark history, behind
 * `acadScoreSheets` (off: 404 SCORE_SHEETS_DISABLED).
 *
 *   GET  /academics/exams/:examId/score-sheets                              exams:view
 *   POST /academics/exams/:examId/score-sheets/submit                       exam-scores:enter
 *   POST /academics/exams/:examId/score-sheets/{return|check|lock}          exams:transition
 *   GET  /academics/exams/:examId/score-change-requests                     exams:view
 *   POST /academics/exams/:examId/score-change-requests                     exam-scores:enter
 *   POST /academics/exams/:examId/score-change-requests/:requestId/approve  exams:transition
 *   POST /academics/exams/:examId/score-change-requests/:requestId/reject   exams:transition
 *   GET  /academics/exams/:examId/scores/:scoreId/history                   exams:view
 *
 * Every route takes `?schoolId=`. The permission lets the request in; the
 * service then applies the role table (score-sheet.rules.ts): a teacher acts
 * only on their own classrooms of the paper's course, the vice principal
 * checks, the principal and the admin lock.
 */
import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { createZodDto } from 'nestjs-zod';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import {
  createScoreChangeRequestSchema,
  decideScoreChangeRequestSchema,
  examScoreQuerySchema,
  scoreChangeRequestQuerySchema,
  scoreSheetQuerySchema,
  scoreSheetTransitionSchema,
  type ExamScoreHistoryResponseDto,
  type ScoreChangeRequestListResponseDto,
  type ScoreChangeRequestResponseDto,
  type ScoreSheetAction,
  type ScoreSheetListResponseDto,
  type ScoreSheetResponseDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { StrictBody } from '../../common/dto/strict-body';
import type { RequestContext } from '../../common/entities';
import { ScoreSheetsService } from './score-sheets.service';

export class ScoreSheetQueryDtoZ extends createZodDto(scoreSheetQuerySchema) {}
export class ScoreSheetTransitionDtoZ extends createZodDto(scoreSheetTransitionSchema) {}
export class ScoreChangeRequestQueryDtoZ extends createZodDto(scoreChangeRequestQuerySchema) {}
export class CreateScoreChangeRequestDtoZ extends createZodDto(createScoreChangeRequestSchema) {}
export class DecideScoreChangeRequestDtoZ extends createZodDto(decideScoreChangeRequestSchema) {}
export class ExamScoreSchoolQueryDtoZ extends createZodDto(examScoreQuerySchema) {}

function contextOf(tenant: TenantContext, req: Request): RequestContext {
  return {
    userId: tenant.userId,
    tenantId: tenant.tenantId,
    email: tenant.email,
    emailVerified: tenant.emailVerified,
    role: tenant.globalRole,
    jwtToken: (req.headers.authorization || '').replace(/^Bearer\s+/i, ''),
  };
}

@Controller('academics/exams/:examId')
@UseGuards(JwtAuthGuard)
export class ScoreSheetsController {
  constructor(private readonly sheets: ScoreSheetsService) {}

  @Get('score-sheets')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'exams', action: 'view' })
  async list(
    @Param('examId', ParseUUIDPipe) examId: string,
    @Query() q: ScoreSheetQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ScoreSheetListResponseDto> {
    return this.sheets.list(examId, q.schoolId, contextOf(tenant, req), q.examCourseId);
  }

  @Post('score-sheets/submit')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'exam-scores', action: 'enter' })
  @StrictBody(scoreSheetTransitionSchema, 'score-sheets.submit')
  submit(
    @Param('examId', ParseUUIDPipe) examId: string,
    @Query() q: ExamScoreSchoolQueryDtoZ,
    @Body() dto: ScoreSheetTransitionDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ScoreSheetResponseDto> {
    return this.move('submit', examId, q.schoolId, dto, tenant, req);
  }

  @Post('score-sheets/return')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'exams', action: 'transition' })
  @StrictBody(scoreSheetTransitionSchema, 'score-sheets.return')
  giveBack(
    @Param('examId', ParseUUIDPipe) examId: string,
    @Query() q: ExamScoreSchoolQueryDtoZ,
    @Body() dto: ScoreSheetTransitionDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ScoreSheetResponseDto> {
    return this.move('return', examId, q.schoolId, dto, tenant, req);
  }

  @Post('score-sheets/check')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'exams', action: 'transition' })
  @StrictBody(scoreSheetTransitionSchema, 'score-sheets.check')
  check(
    @Param('examId', ParseUUIDPipe) examId: string,
    @Query() q: ExamScoreSchoolQueryDtoZ,
    @Body() dto: ScoreSheetTransitionDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ScoreSheetResponseDto> {
    return this.move('check', examId, q.schoolId, dto, tenant, req);
  }

  @Post('score-sheets/lock')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'exams', action: 'transition' })
  @StrictBody(scoreSheetTransitionSchema, 'score-sheets.lock')
  lock(
    @Param('examId', ParseUUIDPipe) examId: string,
    @Query() q: ExamScoreSchoolQueryDtoZ,
    @Body() dto: ScoreSheetTransitionDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ScoreSheetResponseDto> {
    return this.move('lock', examId, q.schoolId, dto, tenant, req);
  }

  @Get('score-change-requests')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'exams', action: 'view' })
  listChanges(
    @Param('examId', ParseUUIDPipe) examId: string,
    @Query() q: ScoreChangeRequestQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ScoreChangeRequestListResponseDto> {
    return this.sheets.listChangeRequests(examId, q.schoolId, contextOf(tenant, req), { status: q.status, examCourseId: q.examCourseId });
  }

  @Post('score-change-requests')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'exam-scores', action: 'enter' })
  @StrictBody(createScoreChangeRequestSchema, 'score-change-requests.create')
  requestChange(
    @Param('examId', ParseUUIDPipe) examId: string,
    @Query() q: ExamScoreSchoolQueryDtoZ,
    @Body() dto: CreateScoreChangeRequestDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ScoreChangeRequestResponseDto> {
    return this.sheets.createChangeRequest(examId, q.schoolId, dto, contextOf(tenant, req));
  }

  @Post('score-change-requests/:requestId/approve')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'exams', action: 'transition' })
  @StrictBody(decideScoreChangeRequestSchema, 'score-change-requests.approve')
  approve(
    @Param('examId', ParseUUIDPipe) examId: string,
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @Query() q: ExamScoreSchoolQueryDtoZ,
    @Body() dto: DecideScoreChangeRequestDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ScoreChangeRequestResponseDto> {
    return this.sheets.decideChangeRequest(examId, q.schoolId, requestId, 'approve', dto, contextOf(tenant, req));
  }

  @Post('score-change-requests/:requestId/reject')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'exams', action: 'transition' })
  @StrictBody(decideScoreChangeRequestSchema, 'score-change-requests.reject')
  reject(
    @Param('examId', ParseUUIDPipe) examId: string,
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @Query() q: ExamScoreSchoolQueryDtoZ,
    @Body() dto: DecideScoreChangeRequestDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ScoreChangeRequestResponseDto> {
    return this.sheets.decideChangeRequest(examId, q.schoolId, requestId, 'reject', dto, contextOf(tenant, req));
  }

  @Get('scores/:scoreId/history')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'exams', action: 'view' })
  history(
    @Param('examId', ParseUUIDPipe) examId: string,
    @Param('scoreId', ParseUUIDPipe) scoreId: string,
    @Query() q: ExamScoreSchoolQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ExamScoreHistoryResponseDto> {
    return this.sheets.history(examId, q.schoolId, scoreId, contextOf(tenant, req));
  }

  private move(action: ScoreSheetAction, examId: string, schoolId: string, dto: ScoreSheetTransitionDtoZ, tenant: TenantContext, req: Request): Promise<ScoreSheetResponseDto> {
    return this.sheets.transition(examId, schoolId, action, dto, contextOf(tenant, req));
  }
}
