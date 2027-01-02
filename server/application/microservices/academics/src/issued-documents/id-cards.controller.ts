import { BadRequestException, Body, Controller, Get, HttpCode, Logger, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { Request, Response } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import { bulkGradeSheetsSchema, type BulkGradeSheetsResponseDto, type AdmitCardPrintStatusDto } from '@aibrains/shared-types';
import { BulkGradeSheetsDtoZ, ClassGradeSheetsQueryDtoZ, IssuedDocumentQueryDtoZ, AdmitCardsQueryDtoZ, IdCardsQueryDtoZ, SeatPlanQueryDtoZ, ExamRoutineQueryDtoZ, StaffIdCardsQueryDtoZ, InvigilationRosterQueryDtoZ } from '../common/dto/zod-dtos';
import { contextOf } from './issued-documents.controller';
import { IdCardsService } from './id-cards.service';
import { GradeSheetBatchService } from './grade-sheet-batch.service';
import { GradeSheetMergeService } from './grade-sheet-merge.service';
import { StaffIdCardsService } from './staff-id-cards.service';
import { AdmitCardsService } from './admit-cards.service';
import { SeatPlanService } from './seat-plan.service';
import { InvigilationRosterService } from './invigilation-roster.service';
import { ExamRoutineService } from './exam-routine.service';

/**
 * #1858 B6 — a classroom's student ID cards as a PDF. The guard asks for the
 * students permission; the service then allows TenantAdmin, Principal and
 * VicePrincipal at the school only.
 */
@Controller('academics/sections')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class IdCardsController {
  private readonly logger = new Logger(IdCardsController.name);

  constructor(private readonly cards: IdCardsService, private readonly sheets: GradeSheetBatchService, private readonly merged: GradeSheetMergeService) {}

  /**
   * GET /academics/sections/:id/id-cards.pdf?schoolId&layout=sheet|single&students=<ids>&validUntil=
   * The client sends `Accept: application/pdf`: API Gateway decodes a Lambda
   * proxy's base64 body only for a binary media type the request accepts.
   */
  @Get(':id/id-cards.pdf')
  @RequirePermission({ resource: 'students', action: 'view' })
  async getIdCards(
    @Param('id') sectionId: string,
    @Query() query: IdCardsQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    this.logger.log(`GET /academics/sections/${sectionId}/id-cards.pdf — schoolId=${query.schoolId} layout=${query.layout}`);
    const { buffer, fileName } = await this.cards.render(sectionId, query, contextOf(tenant, req));
    sendPdf(res, buffer, fileName);
  }

  /** Lost cards: a new card for each chosen holder, cancelling the one before. A POST, so read-only access cannot do it. */
  @Post(':id/id-cards.pdf')
  @HttpCode(200)
  @RequirePermission({ resource: 'students', action: 'view' })
  async replaceIdCards(
    @Param('id') sectionId: string,
    @Query() query: IdCardsQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    this.logger.log(`POST /academics/sections/${sectionId}/id-cards.pdf — schoolId=${query.schoolId} layout=${query.layout}`);
    const { buffer, fileName } = await this.cards.render(sectionId, query, contextOf(tenant, req), true);
    sendPdf(res, buffer, fileName);
  }

  /**
   * GET /academics/sections/:id/grade-sheets.pdf?schoolId&examId&offset&limit — #1932 C1.5: the
   * classroom's already-issued grade-sheets for the exam as one PDF, a window of the roster at a
   * time (send `Accept: application/pdf`). Flag acadResultPapers; school administration only.
   */
  @Get(':id/grade-sheets.pdf')
  @RequirePermission({ resource: 'students', action: 'view' })
  async getGradeSheets(
    @Param('id') sectionId: string,
    @Query() query: ClassGradeSheetsQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    this.logger.log(`GET /academics/sections/${sectionId}/grade-sheets.pdf — schoolId=${query.schoolId}`);
    const { buffer, fileName } = await this.merged.render(sectionId, query, contextOf(tenant, req));
    sendPdf(res, buffer, fileName);
  }

  /**
   * POST /academics/sections/:id/grade-sheets?schoolId= { examId, limit? } — #1932 C1.5: issues
   * the classroom's grade-sheets for one exam, up to `limit` new ones per call; repeat until
   * `remaining` is 0. Flag acadResultPapers; TenantAdmin, Principal and VicePrincipal only.
   */
  @Post(':id/grade-sheets')
  @HttpCode(200)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(bulkGradeSheetsSchema, 'sections.grade-sheets.bulk')
  async bulkGradeSheets(
    @Param('id') sectionId: string,
    @Query() query: IssuedDocumentQueryDtoZ,
    @Body() dto: BulkGradeSheetsDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<BulkGradeSheetsResponseDto> {
    this.logger.log(`POST /academics/sections/${sectionId}/grade-sheets — schoolId=${query.schoolId}`);
    return this.sheets.run(sectionId, query.schoolId, dto, contextOf(tenant, req));
  }
}

/**
 * #1777 — a school's staff ID cards as a PDF. The guard asks for the teachers
 * permission; the service then allows TenantAdmin, Principal and
 * VicePrincipal at the school only, and identity's own staff reads decide
 * which records and photos come back.
 */
@Controller('academics')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class StaffIdCardsController {
  private readonly logger = new Logger(StaffIdCardsController.name);

  constructor(private readonly cards: StaffIdCardsService) {}

  /** GET /academics/staff-id-cards.pdf?schoolId&role&staff=<ids>&layout=sheet|single&validUntil= (send `Accept: application/pdf`). */
  @Get('staff-id-cards.pdf')
  @RequirePermission({ resource: 'teachers', action: 'view' })
  async getStaffIdCards(
    @Query() query: StaffIdCardsQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    this.logger.log(`GET /academics/staff-id-cards.pdf — schoolId=${query.schoolId} layout=${query.layout}`);
    const { buffer, fileName } = await this.cards.render(query, contextOf(tenant, req));
    sendPdf(res, buffer, fileName);
  }

  /** Lost cards: a new card for each chosen holder, cancelling the one before. A POST, so read-only access cannot do it. */
  @Post('staff-id-cards.pdf')
  @HttpCode(200)
  @RequirePermission({ resource: 'teachers', action: 'view' })
  async replaceStaffIdCards(
    @Query() query: StaffIdCardsQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    this.logger.log(`POST /academics/staff-id-cards.pdf — schoolId=${query.schoolId} layout=${query.layout}`);
    const { buffer, fileName } = await this.cards.render(query, contextOf(tenant, req), true);
    sendPdf(res, buffer, fileName);
  }
}

export function sendPdf(res: Response, buffer: Buffer, fileName: string): void {
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `inline; filename="${encodeURIComponent(fileName)}"`,
    'Content-Length': String(buffer.length),
    'Cache-Control': 'private, no-store',
  });
  res.send(buffer);
}

/**
 * #1782 — admit cards for a classroom sitting a school exam, as a PDF. The
 * guard asks for the students permission; the service then allows
 * TenantAdmin, Principal and VicePrincipal at the school only.
 */
@Controller('academics/exams')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class AdmitCardsController {
  private readonly logger = new Logger(AdmitCardsController.name);

  constructor(private readonly cards: AdmitCardsService) {}

  /** GET /academics/exams/:examId/admit-cards/status?schoolId — #2689, the school administration only. */
  @Get(':examId/admit-cards/status')
  @RequirePermission({ resource: 'students', action: 'view' })
  async getPrintStatus(
    @Param('examId') examId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<AdmitCardPrintStatusDto> {
    if (!schoolId) throw new BadRequestException('schoolId is required');
    return this.cards.printStatus(examId, schoolId, contextOf(tenant, req));
  }

  /** GET /academics/exams/:examId/admit-cards.pdf?schoolId&sectionId&students=<ids> (send `Accept: application/pdf`). */
  @Get(':examId/admit-cards.pdf')
  @RequirePermission({ resource: 'students', action: 'view' })
  async getAdmitCards(
    @Param('examId') examId: string,
    @Query() query: AdmitCardsQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    this.logger.log(`GET /academics/exams/${examId}/admit-cards.pdf — schoolId=${query.schoolId} sectionId=${query.sectionId}`);
    const { buffer, fileName } = await this.cards.render(examId, query, contextOf(tenant, req));
    sendPdf(res, buffer, fileName);
  }

  /** Lost cards: a new card for each chosen holder, cancelling the one before. A POST, so read-only access cannot do it. */
  @Post(':examId/admit-cards.pdf')
  @HttpCode(200)
  @RequirePermission({ resource: 'students', action: 'view' })
  async replaceAdmitCards(
    @Param('examId') examId: string,
    @Query() query: AdmitCardsQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    this.logger.log(`POST /academics/exams/${examId}/admit-cards.pdf — schoolId=${query.schoolId} sectionId=${query.sectionId}`);
    const { buffer, fileName } = await this.cards.render(examId, query, contextOf(tenant, req), true);
    sendPdf(res, buffer, fileName);
  }
}

/** #1782 — the exam seat plan across the rooms the school picks. */
@Controller('academics/exams')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SeatPlanController {
  private readonly logger = new Logger(SeatPlanController.name);

  constructor(private readonly plans: SeatPlanService) {}

  /** GET /academics/exams/:examId/seat-plan.pdf?schoolId&rooms=<ids>&date&seatsPerRoom (send `Accept: application/pdf`). */
  @Get(':examId/seat-plan.pdf')
  @RequirePermission({ resource: 'students', action: 'view' })
  async getSeatPlan(
    @Param('examId') examId: string,
    @Query() query: SeatPlanQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    this.logger.log(`GET /academics/exams/${examId}/seat-plan.pdf — schoolId=${query.schoolId} rooms=${query.rooms.length}`);
    const { buffer, fileName } = await this.plans.render(examId, query, contextOf(tenant, req));
    sendPdf(res, buffer, fileName);
  }
}

/** #1782 — the exam invigilation duty roster. */
@Controller('academics/exams')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class InvigilationRosterController {
  private readonly logger = new Logger(InvigilationRosterController.name);

  constructor(private readonly rosters: InvigilationRosterService) {}

  /** GET /academics/exams/:examId/invigilation.pdf?schoolId&rooms=<ids>&staff=<ids>&perRoom&from&to (send `Accept: application/pdf`). */
  @Get(':examId/invigilation.pdf')
  @RequirePermission({ resource: 'students', action: 'view' })
  async getInvigilationRoster(
    @Param('examId') examId: string,
    @Query() query: InvigilationRosterQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    this.logger.log(`GET /academics/exams/${examId}/invigilation.pdf — schoolId=${query.schoolId} rooms=${query.rooms.length}`);
    const { buffer, fileName } = await this.rosters.render(examId, query, contextOf(tenant, req));
    sendPdf(res, buffer, fileName);
  }
}

/** #2387 — the printable exam routine. */
@Controller('academics/exams')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ExamRoutineController {
  private readonly logger = new Logger(ExamRoutineController.name);

  constructor(private readonly routines: ExamRoutineService) {}

  /** GET /academics/exams/:examId/routine.pdf?schoolId (send `Accept: application/pdf`). */
  @Get(':examId/routine.pdf')
  @RequirePermission({ resource: 'students', action: 'view' })
  async getExamRoutine(
    @Param('examId') examId: string,
    @Query() query: ExamRoutineQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    this.logger.log(`GET /academics/exams/${examId}/routine.pdf — schoolId=${query.schoolId}`);
    const { buffer, fileName } = await this.routines.render(examId, query, contextOf(tenant, req));
    sendPdf(res, buffer, fileName);
  }
}
