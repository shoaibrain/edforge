/**
 * Sections Controller - Course section management endpoints
 *
 * Ed-Fi Alignment: Maps to Ed-Fi Section and StudentSectionAssociation.
 */

import {
  batchEnrollStudentsInSectionSchema,
  checkSectionRequestSchema,
  closeSectionSchema,
  bulkCreateSectionsByGradeSchema,
  createSectionSchema,
  dropStudentFromSectionSchema,
  enrollStudentInSectionSchema,
  correctSectionBeginDateSchema,
  moveStudentBetweenSectionsSchema,
  reopenSectionSchema,
  sectionRollNumbersSchema,
  sectionAttentionQuerySchema,
  sectionTimetableQuerySchema,
  sectionTimetableRangeQuerySchema,
  updateSectionSchema,
  type BulkCreateSectionsByGradeResponseDto,
  type CheckSectionRequestDto,
  type CheckSectionResponseDto,
  type CloseSectionResponseDto,
  type SectionAvailabilityResponseDto,
  type SectionBatchEnrollResponseDto,
  type SectionEligibleStudentsResponseDto,
  type SectionGradeMismatchReportDto,
  type SectionIdentifierAvailabilityResponseDto,
  type SectionImpactResponseDto,
  type SectionMoveResponseDto,
  type SectionRollNumbersResponseDto,
  type SectionTimetableResponseDto,
  type SectionTimetableRangeResponseDto,
  type SectionAttentionResponseDto,
} from '@aibrains/shared-types';
import { ZodValidationPipe } from 'nestjs-zod';
import type { z } from 'zod';
import { StrictBody } from '../common/dto/strict-body';
import { copyYearSchema, copyYearUndoSchema, type CopyYearResult, type CopyYearUndoResult } from '@aibrains/shared-types';
import { SectionCopyYearService } from './section-copy-year.service';
import { addClassSchema, type AddClassResult } from '@aibrains/shared-types';
import { SectionAddClassService } from './section-add-class.service';
import {
  Controller,
  Get,
  Post,
  Patch,
  Put,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
  Res,
  HttpCode,
  HttpStatus,
  Logger,
  BadRequestException,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { SectionsService } from './sections.service';
import type { ClassTeacherItem } from './class-teachers';
import { SectionEnrollmentService } from './section-enrollment.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import {
  SectionResponseDto,
  StudentSectionResponseDto,
  SectionRosterResponseDto,
  SectionsSummaryResponseDto,
} from '@aibrains/shared-types';
import {
  BatchEnrollStudentsInSectionDtoZ,
  CloseSectionDtoZ,
  ReopenSectionDtoZ,
  SectionEligibleStudentsQueryDtoZ,
  SectionGradeMismatchQueryDtoZ,
  SectionRosterPdfQueryDtoZ,
  DropStudentFromSectionDtoZ,
  MoveStudentBetweenSectionsDtoZ,
  SectionRollNumbersDtoZ,
  CreateSectionDtoZ,
  UpdateSectionDtoZ,
  EnrollStudentInSectionDtoZ,
  CorrectSectionBeginDateDtoZ,
  SectionAvailabilityQueryDtoZ,
  SectionIdentifierAvailabilityQueryDtoZ,
} from '../common/dto/zod-dtos';
import { SectionRulesService } from './section-rules.service';
import { SectionLifecycleService } from './section-lifecycle.service';
import { SectionRosterPdfService } from './section-roster-pdf.service';
import { SectionsSummaryService } from './sections-summary.service';
import { SectionTimetableService } from './section-timetable.service';
import { SectionAttentionService } from './section-attention.service';
import { PortalTimetableRead } from '../common/decorators/portal-timetable-read.decorator';
import { RequestContext } from '../common/entities';

interface SectionListResponseDto {
  items: SectionResponseDto[];
  lastEvaluatedKey?: string;
  hasMore: boolean;
  total?: number;
}

/** A real YYYY-MM-DD calendar date (2026-02-30 is not). */
export function isCalendarDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const d = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === date;
}

function parseBody<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'The request body is not valid.',
      meta: { fields: parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })) },
    });
  }
  return parsed.data;
}

@Controller('academics/sections')
@UseGuards(JwtAuthGuard)
export class SectionsController {
  private readonly logger = new Logger(SectionsController.name);

  constructor(
    private readonly sectionsService: SectionsService,
    private readonly enrollmentService: SectionEnrollmentService,
    private readonly sectionRules: SectionRulesService,
    private readonly lifecycle: SectionLifecycleService,
    private readonly rosterPdf: SectionRosterPdfService,
    private readonly summaryService: SectionsSummaryService,
    private readonly timetableService: SectionTimetableService,
    private readonly attentionService: SectionAttentionService,
    private readonly copyYear: SectionCopyYearService,
    private readonly addClass: SectionAddClassService,
  ) {}

  /**
   * Create a new section
   * POST /academics/sections
   */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'create' })
  @StrictBody(createSectionSchema, 'sections.create')
  async createSection(
    @Body() body: Record<string, unknown>,
    @Query('mode') mode: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SectionResponseDto | BulkCreateSectionsByGradeResponseDto | CopyYearResult | CopyYearUndoResult | AddClassResult> {
    this.logger.log(`POST /academics/sections${mode ? `?mode=${mode}` : ''} — bodyKeys=${Object.keys(body ?? {}).join(',')}`);
    const context = this.buildContext(tenant, req);
    if (mode === 'bulk-by-grade') {
      return this.sectionsService.bulkCreateByGrade(parseBody(bulkCreateSectionsByGradeSchema, body), context);
    }
    if (mode === 'copy-year') {
      return this.copyYear.copyYear(parseBody(copyYearSchema, body), context);
    }
    if (mode === 'copy-year-undo') {
      return this.copyYear.undo(parseBody(copyYearUndoSchema, body), context);
    }
    if (mode === 'add-class') {
      return this.addClass.addClass(parseBody(addClassSchema, body), context);
    }
    if (mode) {
      throw new BadRequestException({ code: 'SECTION_CREATE_MODE_UNSUPPORTED', message: "mode must be 'bulk-by-grade', 'add-class', 'copy-year' or 'copy-year-undo' when sent" });
    }
    return this.sectionsService.createSection(parseBody(createSectionSchema, body), context);
  }

  /**
   * List sections for a school
   * GET /academics/sections?schoolId=xxx
   * R4B-11: `view=timetable&date=&(teacher=me|staffId|studentId|sectionId|scope=school)` is the day's ordered timetable.
   * FE#1050: `view=attention[&academicYearId][&date]` is the school's setup problems.
   * Never cached: an edit must show at once (#1737).
   */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'view' })
  @PortalTimetableRead()
  async listSections(
    @Query('schoolId') schoolId: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @Query('courseId') courseId: string,
    @Query('teacherId') teacherId: string,
    @Query('academicYearId') academicYearId: string,
    @Query('isActive') isActive: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('teacher') teacher?: string,
    @Query('date') date?: string,
    @Query('view') view?: string,
    @Query('staffId') staffId?: string,
    @Query('studentId') studentId?: string,
    @Query('sectionId') sectionId?: string,
    @Query('scope') scope?: string,
    @Res({ passthrough: true }) res?: Response,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('cover') cover?: string,
    @Query('classOf') classOf?: string,
  ): Promise<SectionListResponseDto | SectionTimetableResponseDto | SectionTimetableRangeResponseDto | SectionAttentionResponseDto> {
    this.logger.log(`GET /academics/sections — schoolId=${schoolId} courseId=${courseId || '[none]'} teacherId=${teacherId || '[none]'} academicYearId=${academicYearId || '[none]'} isActive=${isActive || '[none]'} limit=${limit || '50'} cursor=${cursor ? '[provided]' : '[none]'} teacher=${teacher || '[none]'}`);
    const context = this.buildContext(tenant, req);
    res?.setHeader('Cache-Control', 'private, no-store');

    if (view === 'attention') {
      const parsed = sectionAttentionQuerySchema.safeParse({ schoolId, view, date, academicYearId: academicYearId || undefined });
      if (!parsed.success) {
        throw new BadRequestException({
          code: 'INVALID_ATTENTION_QUERY',
          message: parsed.error.issues[0]?.message ?? 'Invalid attention query',
          meta: { fields: [...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? 'view')))] },
        });
      }
      return this.attentionService.attention(parsed.data, context);
    }

    if (view === 'timetable' && (from || to)) {
      const ranged = sectionTimetableRangeQuerySchema.safeParse({
        schoolId, view, from, to, scope: scope || undefined, staffId: staffId || undefined, academicYearId: academicYearId || undefined, limit: limit || undefined, cursor: cursor || undefined,
      });
      if (!ranged.success) {
        throw new BadRequestException({
          code: 'INVALID_TIMETABLE_QUERY',
          message: ranged.error.issues[0]?.message ?? 'Invalid timetable query',
          meta: { fields: [...new Set(ranged.error.issues.map((i) => String(i.path[0] ?? 'view')))] },
        });
      }
      return this.timetableService.timetableRange(ranged.data, context);
    }

    if (view !== undefined) {
      const parsed = sectionTimetableQuerySchema.safeParse({
        schoolId, view, date, teacher, staffId, studentId, sectionId, classOf, academicYearId: academicYearId || undefined,
        scope, ...(scope === 'school' && { limit: limit || undefined, cursor: cursor || undefined }), cover: cover || undefined,
      });
      if (!parsed.success) {
        throw new BadRequestException({
          code: 'INVALID_TIMETABLE_QUERY',
          message: parsed.error.issues[0]?.message ?? 'Invalid timetable query',
          meta: { fields: [...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? 'view')))] },
        });
      }
      return this.timetableService.timetable(parsed.data, context);
    }

    if (teacher !== undefined) {
      if (teacher !== 'me') {
        throw new BadRequestException({ code: 'INVALID_TEACHER', message: "teacher must be 'me'", meta: { fields: ['teacher'] } });
      }
      if (date !== undefined && !isCalendarDate(date)) {
        throw new BadRequestException({ code: 'INVALID_DATE', message: 'date must be YYYY-MM-DD', meta: { fields: ['date'] } });
      }
      return this.sectionsService.listTaughtSections(schoolId, date, context, academicYearId || undefined);
    }

    const result = await this.sectionsService.listSections(
      schoolId,
      context,
      limit ? parseInt(limit, 10) : 50,
      cursor,
      {
        courseId,
        teacherId,
        academicYearId,
        isActive: isActive !== undefined ? isActive === 'true' : undefined,
        search,
        status: status === 'open' || status === 'closed' ? status : undefined,
      },
    );

    return {
      items: result.items,
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
      total: result.total,
      ...(result.partial ? { partial: true } : {}),
    };
  }

  /**
   * NET-1 — every open classroom with its student count, the day's attendance
   * and the term's gradebook, in one request.
   * GET /academics/sections/summary?schoolId=xxx&termId=xxx&date=yyyy-mm-dd&academicYearId=xxx
   */
  @Get('summary')
  @UseGuards(PermissionGuard, AcademicAggregatesStaffOnlyGuard)
  @RequirePermission({ resource: 'scheduling', action: 'view' })
  async getSectionsSummary(
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('termId') termId?: string,
    @Query('date') date?: string,
    @Query('academicYearId') academicYearId?: string,
    @Query('teacher') teacher?: string,
    @Query('include') include?: string,
  ): Promise<SectionsSummaryResponseDto> {
    this.logger.log(`GET /academics/sections/summary — schoolId=${schoolId} termId=${termId || '[none]'} date=${date || '[today]'} teacher=${teacher || '[none]'} include=${include || '[none]'}`);
    return this.summaryService.summary(
      {
        schoolId,
        termId: termId || undefined,
        date: date || undefined,
        academicYearId: academicYearId || undefined,
        teacher: (teacher || undefined) as 'me' | undefined,
        include: include || undefined,
      },
      this.buildContext(tenant, req),
    );
  }

  /**
   * Dry run of create or edit: every classroom rule, nothing written (ACAD-3.B09).
   * POST /academics/sections/check
   */
  @Post('check')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  @StrictBody(checkSectionRequestSchema, 'sections.check')
  async checkSection(
    // A union body: createZodDto can't make a class of it, so the pipe takes the schema.
    @Body(new ZodValidationPipe(checkSectionRequestSchema)) body: CheckSectionRequestDto,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<CheckSectionResponseDto> {
    this.logger.log(`POST /academics/sections/check — mode=${body.mode} bodyKeys=${Object.keys(body.section).join(',')}`);
    return this.sectionRules.check(body, this.buildContext(tenant, req));
  }

  /**
   * #2376: who is class teacher of which classes; `staffId` narrows to one person.
   * GET /academics/sections/class-teachers?schoolId&staffId&academicYearId
   * Every staff role reads it, so no resource permission: Nurse and Accountant
   * hold no `scheduling:view`. Declared before GET :id.
   */
  @Get('class-teachers')
  @UseGuards(AcademicAggregatesStaffOnlyGuard)
  async getClassTeachers(
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('staffId') staffId?: string,
    @Query('academicYearId') academicYearId?: string,
  ): Promise<{ academicYearId: string | null; items: ClassTeacherItem[] }> {
    this.logger.log(`GET /academics/sections/class-teachers — schoolId=${schoolId} staffId=${staffId || '[all]'}`);
    if (typeof schoolId !== 'string' || !schoolId) {
      throw new BadRequestException({ code: 'INVALID_CLASS_TEACHER_QUERY', message: 'schoolId is required', meta: { fields: ['schoolId'] } });
    }
    return this.sectionsService.listClassTeachers(schoolId, this.buildContext(tenant, req), {
      staffId: staffId || undefined,
      academicYearId: academicYearId || undefined,
    });
  }

  /**
   * Whether an identifier is free for a course this year, and the next free one.
   * GET /academics/sections/identifier-availability?schoolId&courseId&academicYearId&identifier
   * Declared before GET :id so the path is not read as a section id.
   */
  @Get('identifier-availability')
  @UseGuards(PermissionGuard, AcademicAggregatesStaffOnlyGuard)
  @RequirePermission({ resource: 'scheduling', action: 'view' })
  async getIdentifierAvailability(
    @Query() query: SectionIdentifierAvailabilityQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SectionIdentifierAvailabilityResponseDto> {
    this.logger.log(`GET /academics/sections/identifier-availability — schoolId=${query.schoolId} courseId=${query.courseId}`);
    return this.sectionRules.identifierAvailability(query, this.buildContext(tenant, req));
  }

  /**
   * Busy and free periods across the school week for chosen staff and a room.
   * GET /academics/sections/availability?schoolId&academicYearId&staffIds&locationId
   */
  @Get('availability')
  @UseGuards(PermissionGuard, AcademicAggregatesStaffOnlyGuard)
  @RequirePermission({ resource: 'scheduling', action: 'view' })
  async getAvailability(
    @Query() query: SectionAvailabilityQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SectionAvailabilityResponseDto> {
    this.logger.log(`GET /academics/sections/availability — schoolId=${query.schoolId} staff=${query.staffIds?.length ?? 0} room=${query.locationId ? 'yes' : 'no'}`);
    return this.sectionRules.availability(query, this.buildContext(tenant, req));
  }

  /**
   * Students in classrooms whose course does not include their grade (ACAD-3.B08).
   * GET /academics/sections/grade-mismatches?schoolId&academicYearId
   */
  @Get('grade-mismatches')
  @UseGuards(PermissionGuard, AcademicAggregatesStaffOnlyGuard)
  @RequirePermission({ resource: 'scheduling', action: 'view' })
  async getGradeMismatches(
    @Query() query: SectionGradeMismatchQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SectionGradeMismatchReportDto> {
    this.logger.log(`GET /academics/sections/grade-mismatches — schoolId=${query.schoolId} academicYearId=${query.academicYearId ?? '[all]'}`);
    return this.enrollmentService.gradeMismatchReport(query.schoolId, query.academicYearId, this.buildContext(tenant, req));
  }

  /**
   * Students, attendance days, marks and classwork that belong to a classroom.
   * GET /academics/sections/:id/impact?schoolId=xxx
   */
  @Get(':id/impact')
  @UseGuards(PermissionGuard, AcademicAggregatesStaffOnlyGuard)
  @RequirePermission({ resource: 'scheduling', action: 'view' })
  async getSectionImpact(
    @Param('id') sectionId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SectionImpactResponseDto> {
    this.logger.log(`GET /academics/sections/${sectionId}/impact — schoolId=${schoolId}`);
    return this.sectionRules.impact(sectionId, schoolId, this.buildContext(tenant, req));
  }

  /**
   * Get a section by ID
   * GET /academics/sections/:id?schoolId=xxx
   */
  @Get(':id')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'view' })
  async getSection(
    @Param('id') sectionId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SectionResponseDto> {
    this.logger.log(`GET /academics/sections/${sectionId} — schoolId=${schoolId}`);
    const context = this.buildContext(tenant, req);
    return this.sectionsService.getSection(sectionId, schoolId, context);
  }

  /**
   * Update a section
   * PATCH /academics/sections/:id?schoolId=xxx
   */
  @Patch(':id')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  @StrictBody(updateSectionSchema, 'sections.update')
  async updateSection(
    @Param('id') sectionId: string,
    @Query('schoolId') schoolId: string,
    @Body() dto: UpdateSectionDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SectionResponseDto> {
    this.logger.log(`PATCH /academics/sections/${sectionId} — schoolId=${schoolId} bodyKeys=${Object.keys(dto).join(',')}`);
    const context = this.buildContext(tenant, req);
    return this.sectionsService.updateSection(sectionId, schoolId, dto, context);
  }

  /**
   * Soft-delete a section
   * DELETE /academics/sections/:id?schoolId=xxx
   */
  @Delete(':id')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'delete' })
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteSection(
    @Param('id') sectionId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<void> {
    this.logger.log(`DELETE /academics/sections/${sectionId} — schoolId=${schoolId}`);
    const context = this.buildContext(tenant, req);
    return this.sectionsService.deleteSection(sectionId, schoolId, context);
  }

  /**
   * Close a classroom: move listed students, end the rest, mark it closed (ACAD-3.B06).
   * POST /academics/sections/:id/close?schoolId=xxx
   */
  @Post(':id/close')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'delete' })
  @StrictBody(closeSectionSchema, 'sections.close')
  async closeSection(
    @Param('id') sectionId: string,
    @Query('schoolId') schoolId: string,
    @Body() dto: CloseSectionDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<CloseSectionResponseDto> {
    this.logger.log(`POST /academics/sections/${sectionId}/close — schoolId=${schoolId} reason=${dto.reason} moves=${dto.moves?.length ?? 0}`);
    return this.lifecycle.close(sectionId, schoolId, dto, this.buildContext(tenant, req));
  }

  /**
   * Reopen a closed classroom; ended memberships stay ended (ACAD-3.B06).
   * POST /academics/sections/:id/reopen?schoolId=xxx
   */
  @Post(':id/reopen')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'delete' })
  @StrictBody(reopenSectionSchema, 'sections.reopen')
  async reopenSection(
    @Param('id') sectionId: string,
    @Query('schoolId') schoolId: string,
    @Body() dto: ReopenSectionDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SectionResponseDto> {
    this.logger.log(`POST /academics/sections/${sectionId}/reopen — schoolId=${schoolId}`);
    return this.lifecycle.reopen(sectionId, schoolId, dto, this.buildContext(tenant, req));
  }

  // ------------------------------------------
  // Section Enrollment Endpoints
  // ------------------------------------------

  /**
   * Enroll a student in a section
   * POST /academics/sections/:id/students?schoolId=xxx
   */
  @Post(':id/students')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  @StrictBody(enrollStudentInSectionSchema, 'sections.enroll')
  async enrollStudent(
    @Param('id') sectionId: string,
    @Query('schoolId') schoolId: string,
    @Body() dto: EnrollStudentInSectionDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<StudentSectionResponseDto> {
    this.logger.log(`POST /academics/sections/${sectionId}/students — schoolId=${schoolId} studentId=${dto.studentId}`);
    const context = this.buildContext(tenant, req);
    return this.enrollmentService.enrollStudent(sectionId, schoolId, dto.studentId, context, dto.beginDate);
  }

  /**
   * Enroll many students; each is enrolled or refused with its code (ACAD-3.B02).
   * POST /academics/sections/:id/students/batch?schoolId=xxx
   */
  @Post(':id/students/batch')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  @StrictBody(batchEnrollStudentsInSectionSchema, 'sections.enrollBatch')
  async enrollStudents(
    @Param('id') sectionId: string,
    @Query('schoolId') schoolId: string,
    @Body() dto: BatchEnrollStudentsInSectionDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SectionBatchEnrollResponseDto> {
    this.logger.log(`POST /academics/sections/${sectionId}/students/batch — schoolId=${schoolId} count=${dto.studentIds.length}`);
    return this.enrollmentService.enrollStudents(sectionId, schoolId, dto.studentIds, this.buildContext(tenant, req), dto.beginDate);
  }

  /**
   * Who can join the classroom, each with the reason they can't (ACAD-3.B07).
   * GET /academics/sections/:id/eligible-students?schoolId=xxx&search=
   */
  @Get(':id/eligible-students')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  async getEligibleStudents(
    @Param('id') sectionId: string,
    @Query() query: SectionEligibleStudentsQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SectionEligibleStudentsResponseDto> {
    this.logger.log(`GET /academics/sections/${sectionId}/eligible-students — schoolId=${query.schoolId} search=${query.search ? '[provided]' : '[none]'}`);
    return this.enrollmentService.eligibleStudents(sectionId, query.schoolId, query.search, this.buildContext(tenant, req));
  }

  /**
   * The class list as a PDF on the school letterhead (ACAD-3.B05).
   * GET /academics/sections/:id/roster.pdf?schoolId&include=studentId,grade&order=name|studentId|grade&students=<ids>
   * The client sends `Accept: application/pdf`: API Gateway decodes a Lambda
   * proxy's base64 body only for a binary media type the request accepts.
   */
  @Get(':id/roster.pdf')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'view' })
  async getRosterPdf(
    @Param('id') sectionId: string,
    @Query() query: SectionRosterPdfQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    this.logger.log(`GET /academics/sections/${sectionId}/roster.pdf — schoolId=${query.schoolId} order=${query.order}`);
    const { buffer, fileName } = await this.rosterPdf.render(sectionId, query, this.buildContext(tenant, req));
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${encodeURIComponent(fileName)}"`,
      'Content-Length': String(buffer.length),
      'Cache-Control': 'private, no-store',
    });
    res.send(buffer);
  }

  /**
   * Get section roster (enrolled students)
   * GET /academics/sections/:id/students?schoolId=xxx
   */
  @Get(':id/students')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'view' })
  async getSectionRoster(
    @Param('id') sectionId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('date') date?: string,
  ): Promise<SectionRosterResponseDto> {
    this.logger.log(`GET /academics/sections/${sectionId}/students — schoolId=${schoolId} date=${date ?? 'current'}`);
    if (date !== undefined && !isCalendarDate(date)) {
      throw new BadRequestException({ code: 'ROSTER_DATE_INVALID', message: 'date must be YYYY-MM-DD', meta: { fields: ['date'] } });
    }
    const context = this.buildContext(tenant, req);
    return this.enrollmentService.getSectionRoster(sectionId, schoolId, context, date);
  }

  /**
   * ACAD-5.B09 — set or clear the classroom's roll numbers in bulk (POL-A1).
   * PUT /academics/sections/:id/roll-numbers?schoolId=xxx
   */
  @Put(':id/roll-numbers')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  @StrictBody(sectionRollNumbersSchema, 'sections.rollNumbers')
  async setRollNumbers(
    @Param('id') sectionId: string,
    @Query('schoolId') schoolId: string,
    @Body() dto: SectionRollNumbersDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SectionRollNumbersResponseDto> {
    this.logger.log(`PUT /academics/sections/${sectionId}/roll-numbers — schoolId=${schoolId} items=${dto.items.length}`);
    return this.enrollmentService.setRollNumbers(sectionId, schoolId, dto, this.buildContext(tenant, req));
  }

  /**
   * Correct when a student's place in the classroom began (school leaders).
   * PATCH /academics/sections/:id/students/:studentId/begin-date?schoolId=xxx
   */
  @Patch(':id/students/:studentId/begin-date')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'delete' })
  @StrictBody(correctSectionBeginDateSchema, 'sections.beginDate')
  async correctBeginDate(
    @Param('id') sectionId: string,
    @Param('studentId') studentId: string,
    @Query('schoolId') schoolId: string,
    @Body() dto: CorrectSectionBeginDateDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<{ sectionId: string; studentId: string; beginDate: string }> {
    return this.enrollmentService.correctBeginDate(sectionId, schoolId, studentId, dto.beginDate, this.buildContext(tenant, req));
  }

  /**
   * Move a student to another classroom of the same course, in one transaction (ACAD-3.B03).
   * POST /academics/sections/:id/students/:studentId/move?schoolId=xxx
   */
  @Post(':id/students/:studentId/move')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  @StrictBody(moveStudentBetweenSectionsSchema, 'sections.move')
  async moveStudent(
    @Param('id') sectionId: string,
    @Param('studentId') studentId: string,
    @Query('schoolId') schoolId: string,
    @Body() dto: MoveStudentBetweenSectionsDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SectionMoveResponseDto> {
    this.logger.log(`POST /academics/sections/${sectionId}/students/${studentId}/move — schoolId=${schoolId} toSectionId=${dto.toSectionId}`);
    return this.enrollmentService.moveStudent(sectionId, schoolId, studentId, dto, this.buildContext(tenant, req));
  }

  /**
   * Drop a student from a section
   * DELETE /academics/sections/:id/students/:studentId?schoolId=xxx
   */
  @Delete(':id/students/:studentId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'delete' })
  @HttpCode(HttpStatus.NO_CONTENT)
  @StrictBody(dropStudentFromSectionSchema, 'sections.drop')
  async dropStudent(
    @Param('id') sectionId: string,
    @Param('studentId') studentId: string,
    @Query('schoolId') schoolId: string,
    @Body() dto: DropStudentFromSectionDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<void> {
    this.logger.log(`DELETE /academics/sections/${sectionId}/students/${studentId} — schoolId=${schoolId} reason=${dto?.reason ?? '[none]'}`);
    const context = this.buildContext(tenant, req);
    return this.enrollmentService.dropStudent(sectionId, schoolId, studentId, context, { reason: dto?.reason, endDate: dto?.endDate });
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
