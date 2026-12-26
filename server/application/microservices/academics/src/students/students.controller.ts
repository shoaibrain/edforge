/**
 * Students Controller - Student management endpoints
 */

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
  NotFoundException,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { SchoolFromRecord } from '../common/decorators/school-from-record.decorator';
import { CheckedSchool } from '../common/decorators/checked-school.decorator';
import { StudentsService, StudentProfileDto } from './students.service';
import type { StudentPresenceDto } from './student-presence';
import { IemisImportJobsService } from './iemis-import-jobs.service';
import { AcademicsJobsDispatcherService } from './academics-jobs-dispatcher.service';
import { IemisImportJob } from '../common/entities/iemis-import-job.entity';
import { EnrollmentService } from '../enrollment/enrollment.service';
import { AttendanceService } from '../attendance/attendance.service';
import { SectionEnrollmentService } from '../sections/section-enrollment.service';
import { GradesService } from '../grades/grades.service';
import { GpaCalculatorService, GpaResult } from '../grades/gpa-calculator.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, RequirePermission } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StudentWriteSchoolGuard } from './student-write-school.guard';
import {
  StudentResponseDto,
  StudentListItemDto,
  StudentListInclude,
  StudentAttendanceSummaryDto,
  StudentSectionResponseDto,
  studentStatusSchema,
  studentListSortSchema,
  studentListIncludeSchema,
  GuardianLinkResultDto,
  StudentLoginResultDto,
  HistoricalStudentDto,
  studentDuplicateCheckSchema,
  StudentDuplicateCheckDto,
  StudentDuplicateCheckResponseDto,
  type DuplicateCandidatesWithSectionResponseDto,
  duplicateDismissSchema,
  type DuplicateDismissDto,
  type DuplicateDismissResponseDto,
  studentMergeSchema,
  StudentMergeResultDto,
  studentTestRecordSchema,
  genericStudentImportSchema,
  importUndoSchema,
  type ImportUndoResultDto,
  GenericImportResultDto,
  GenericImportJobAckDto,
} from '@aibrains/shared-types';
import { CreateStudentDtoZ, UpdateStudentDtoZ, StudentDescriptorPatchDtoZ, CreateStudentLoginDtoZ, StudentMergeDtoZ, StudentTestRecordDtoZ, GenericStudentImportDtoZ, ImportUndoDtoZ } from '../common/dto/zod-dtos';
import { StudentMergeService } from './student-merge.service';
import { ImportUndoService } from './import-undo.service';
import { StrictBody } from '../common/dto/strict-body';
import { MATCH_REASON_TEXT } from './student-matching';
import { RequestContext } from '../common/entities';
import { GradeResponseDto } from '../common/mappers/grade.mapper';

const IEMIS_IMPORT_MAX_ROWS = 1000;

class IemisImportDtoZ extends createZodDto(z.object({
  students: z.array(z.record(z.unknown())).max(IEMIS_IMPORT_MAX_ROWS),
  schoolId: z.string().min(1),
  dryRun: z.boolean().optional(),
  enrollInAcademicYearId: z.string().min(1).optional(),
})) {}

class LinkGuardianDtoZ extends createZodDto(z.object({
  userId: z.string().min(1),
  guardianId: z.string().min(1).optional(),
  guardianEmail: z.string().min(1).max(320),
})) {}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_STUDENT_RATES_WINDOW_DAYS = 366;

function inclusiveDaysUTC(startDate: string, endDate: string): number {
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  if (Number.isNaN(start) || Number.isNaN(end)) return Number.NaN;
  return Math.floor((end - start) / 86_400_000) + 1;
}

// Type aliases for list responses
interface StudentListResponseDto {
  items: StudentListItemDto[];
  lastEvaluatedKey?: string;
  hasMore: boolean;
  total?: number;
  partial?: boolean;
}

interface EnrollmentListResponseDto {
  items: any[];
  hasMore: boolean;
}

interface AttendanceListResponseDto {
  items: any[];
  hasMore: boolean;
}

/** First letter, then one `*` per remaining character (at least one). */
export function maskName(name: string | undefined): string {
  const trimmed = (name ?? '').trim();
  return trimmed ? `${trimmed[0]}${'*'.repeat(Math.max(trimmed.length - 1, 1))}` : '';
}

@Controller('academics/students')
@UseGuards(JwtAuthGuard)
export class StudentsController {
  private readonly logger = new Logger(StudentsController.name);

  constructor(
    private readonly studentsService: StudentsService,
    private readonly iemisImportJobsService: IemisImportJobsService,
    private readonly enrollmentService: EnrollmentService,
    private readonly attendanceService: AttendanceService,
    private readonly sectionEnrollmentService: SectionEnrollmentService,
    private readonly gradesService: GradesService,
    private readonly gpaCalculatorService: GpaCalculatorService,
    private readonly jobsDispatcher: AcademicsJobsDispatcherService,
    private readonly studentMerge: StudentMergeService,
    private readonly importUndo: ImportUndoService,
  ) {}

  /**
   * Create a new student
   * POST /academics/students
   */
  @Post()
  @UseGuards(PermissionGuard, StudentWriteSchoolGuard)
  @RequirePermission({ resource: 'students', action: 'create' })
  async createStudent(
    @Body() createStudentDto: CreateStudentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StudentResponseDto> {
    this.logger.log(`POST /academics/students — body keys=${Object.keys(createStudentDto).join(',')}`);
    const context = this.buildContext(tenant, req);
    return this.studentsService.createStudentOnce(createStudentDto, context);
  }

  /**
   * List students for a school
   * GET /academics/students?schoolId=xxx
   * Opt-in enrichments: `&include=sections,attendanceRate&academicYearId=&termId=&startDate=&endDate=`
   */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async listStudents(
    @Query('schoolId') schoolId: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @Query('gradeLevel') gradeLevel: string,
    @Query('status') status: string,
    @Query('search') search: string,
    @Query('linked') linked: string,
    @Query('sort') sort: string,
    @Query('total') total: string,
    @Query('include') include: string,
    @Query('academicYearId') academicYearId: string,
    @Query('termId') termId: string,
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('sectionId') sectionId?: string,
    @Query('absentToday') absentToday?: string,
    @Query('backToday') backToday?: string,
    @Query('feeOverdue') feeOverdue?: string,
    @Query('tagId') tagId?: string,
    @Query('groupId') groupId?: string,
  ): Promise<StudentListResponseDto> {
    if (feeOverdue !== undefined && feeOverdue !== '') {
      throw new BadRequestException({
        code: 'STUDENT_FEE_OVERDUE_FILTER_UNSUPPORTED',
        message: 'feeOverdue is read from finance: use GET /finance/schools/:schoolId/student-accounts with overdue filters',
      });
    }
    this.logger.log(`GET /academics/students — schoolId=${schoolId} gradeLevel=${gradeLevel || 'all'} status=${status || 'all'} search=${search ? '[provided]' : '[none]'} sort=${sort || 'none'} include=${include || 'none'} limit=${limit || '50'} cursor=${cursor ? '[provided]' : '[none]'}`);
    const sorted = sort === undefined ? undefined : studentListSortSchema.safeParse(sort);
    if (sorted && !sorted.success) {
      throw new BadRequestException({
        code: 'STUDENT_LIST_SORT_INVALID',
        message: `sort must be one of: ${studentListSortSchema.options.join(', ')}`,
        meta: { sort },
      });
    }
    let parsedIncludes: StudentListInclude[] | undefined;
    if (include !== undefined && include.trim() !== '') {
      const tokens = [...new Set(include.split(',').map((t) => t.trim()).filter(Boolean))];
      const validated: StudentListInclude[] = [];
      for (const token of tokens) {
        const parsed = studentListIncludeSchema.safeParse(token);
        if (!parsed.success) {
          throw new BadRequestException({
            code: 'STUDENT_LIST_INCLUDE_INVALID',
            message: `include values must be from: ${studentListIncludeSchema.options.join(', ')}`,
            meta: { include },
          });
        }
        validated.push(parsed.data);
      }
      parsedIncludes = validated;
    }
    if (startDate !== undefined && startDate !== '' && !ISO_DAY.test(startDate)) {
      throw new BadRequestException({
        code: 'INVALID_DATE',
        message: 'startDate must be YYYY-MM-DD',
        meta: { fields: ['startDate'] },
      });
    }
    if (endDate !== undefined && endDate !== '' && !ISO_DAY.test(endDate)) {
      throw new BadRequestException({
        code: 'INVALID_DATE',
        message: 'endDate must be YYYY-MM-DD',
        meta: { fields: ['endDate'] },
      });
    }
    if (startDate && endDate) {
      if (startDate > endDate) {
        throw new BadRequestException({
          code: 'INVALID_DATE_RANGE',
          message: 'startDate must be on or before endDate',
          meta: { startDate, endDate },
        });
      }
      const spanDays = inclusiveDaysUTC(startDate, endDate);
      if (Number.isNaN(spanDays) || spanDays > MAX_STUDENT_RATES_WINDOW_DAYS) {
        throw new BadRequestException({
          code: 'INVALID_DATE_RANGE',
          message: `Date range must not exceed ${MAX_STUDENT_RATES_WINDOW_DAYS} days`,
          meta: { startDate, endDate, maxDays: MAX_STUDENT_RATES_WINDOW_DAYS },
        });
      }
    }
    const context = this.buildContext(tenant, req);
    context.schoolId = schoolId;

    const result = await this.studentsService.listStudents(
      schoolId,
      context,
      limit ? parseInt(limit, 10) : 50,
      cursor,
      { gradeLevel, status, search, sort: sorted?.data, ...(sectionId && { sectionId }), ...(absentToday === 'true' && { absentToday: true }), ...(backToday === 'true' && { backToday: true }), ...(tagId && { tagId }), ...(groupId && { groupId }) },
      {
        linkedOnly: linked === 'true',
        withTotal: total === 'true',
        include: parsedIncludes,
        academicYearId: academicYearId || undefined,
        termId: termId || undefined,
        startDate: startDate || undefined,
        endDate: endDate || undefined,
      },
    );

    return {
      items: result.items,
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
      ...(result.total !== undefined ? { total: result.total } : {}),
      ...(result.partial ? { partial: true } : {}),
    };
  }

  /**
   * Students per grade, counted by status (default `active`)
   * GET /academics/students/grade-counts?schoolId=xxx&status=active
   * MUST be defined BEFORE :id routes to avoid route conflict
   */
  @Get('grade-counts')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async getGradeCounts(
    @Query('schoolId') schoolId: string,
    @Query('status') status: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<{ counts: Array<{ gradeLevel: string; count: number }> }> {
    if (!schoolId) throw new BadRequestException('schoolId is required');
    const parsed = studentStatusSchema.safeParse(status || 'active');
    if (!parsed.success) {
      throw new BadRequestException(`status must be one of: ${studentStatusSchema.options.join(', ')}`);
    }
    this.logger.log(`GET /academics/students/grade-counts — schoolId=${schoolId} status=${parsed.data}`);
    const context = this.buildContext(tenant, req);
    context.schoolId = schoolId;
    return { counts: await this.studentsService.countStudentsByGrade(schoolId, parsed.data, context) };
  }

  /**
   * Check for duplicate students
   * GET /academics/students/check-duplicate?firstName=x&lastName=x&dateOfBirth=x&schoolId=x
   * MUST be defined BEFORE :id routes to avoid route conflict
   */
  @Get('check-duplicate')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'create' })
  async checkDuplicate(
    @Query('firstName') firstName: string,
    @Query('lastName') lastName: string,
    @Query('dateOfBirth') dateOfBirth: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<{ exists: boolean; matches: Array<{ studentId: string; firstName: string; lastName: string }> }> {
    this.logger.log(`GET /academics/students/check-duplicate — firstName=[provided] lastName=[provided] dateOfBirth=[provided] schoolId=${schoolId}`);
    const context = this.buildContext(tenant, req);
    const result = await this.studentsService.checkDuplicate(firstName, lastName, dateOfBirth, schoolId, context);
    return {
      exists: result.exists,
      matches: result.matches.map((m) => ({ studentId: m.studentId, firstName: maskName(m.firstName), lastName: maskName(m.lastName) })),
    };
  }

  @Post('check-duplicate')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'create' })
  @StrictBody(studentDuplicateCheckSchema, 'students.checkDuplicate')
  async checkDuplicateDetailed(
    @Body() body: StudentDuplicateCheckDto,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StudentDuplicateCheckResponseDto> {
    // Only the new field is validated: the rest of the body is checked as it
    // always was, with unknown fields staged by acadStrictDtos.
    const phones = studentDuplicateCheckSchema.shape.guardianPhones.safeParse(body.guardianPhones);
    if (!phones.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'guardianPhones must be at most 10 phone strings', meta: { field: 'guardianPhones' } });
    }
    this.logger.log(`POST /academics/students/check-duplicate — firstName=[provided] lastName=[provided] dateOfBirth=[provided] guardianPhones=${body.guardianPhones?.length ?? 0} schoolId=${body.schoolId}`);
    const context = this.buildContext(tenant, req);
    const results = await this.studentsService.checkDuplicateDetailed(
      body.firstName, body.lastName, body.dateOfBirth, body.schoolId, context, { guardianPhones: phones.data, withExitYear: true },
    );
    return {
      hasDuplicates: results.some(r => r.confidence === 'high' || r.confidence === 'medium'),
      // Masked (CORE-3.B03, XM-03): the caller learns that a likely duplicate
      // exists, which record to open and whether that child has left (#1258.2),
      // not another student's details. dateOfBirth echoes the caller's own
      // input, or the record's on a name-and-phone match.
      matches: results.map(r => ({
        studentId: r.student.studentId,
        firstName: maskName(r.student.firstName),
        lastName: maskName(r.student.lastName),
        dateOfBirth: r.reasons.includes('name_phone') ? body.dateOfBirth : r.student.dateOfBirth,
        confidence: r.confidence,
        matchReasons: r.reasons.map((code) => MATCH_REASON_TEXT[code]),
        reasonCodes: r.reasons,
        status: r.student.status,
        ...(r.exitYear && { exitYear: r.exitYear }),
      })),
    };
  }

  /**
   * ACAD-5.B05 (#1258.3) — groups of records at the school that may be the same child.
   * GET /academics/students/duplicate-candidates?schoolId=&limit=&cursor=
   * MUST be defined BEFORE :id routes to avoid route conflict
   */
  @Get('duplicate-candidates')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  async listDuplicateCandidates(
    @Query('schoolId') schoolId: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<DuplicateCandidatesWithSectionResponseDto> {
    if (!schoolId) throw new BadRequestException('schoolId is required');
    this.logger.log(`GET /academics/students/duplicate-candidates — schoolId=${schoolId}`);
    const context = this.buildContext(tenant, req);
    context.schoolId = schoolId;
    return this.studentsService.findDuplicateCandidates(schoolId, context, limit ? parseInt(limit, 10) : 50, cursor);
  }

  /**
   * "Not the same student": the pair is never offered again.
   * POST /academics/students/duplicate-candidates/dismiss
   * Leaders only (the service checks the acting role); behind `acadDuplicateDismiss`.
   */
  @Post('duplicate-candidates/dismiss')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PermissionGuard, StudentWriteSchoolGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(duplicateDismissSchema, 'students.dismissDuplicate')
  async dismissDuplicate(
    @Body() body: DuplicateDismissDto,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<DuplicateDismissResponseDto> {
    const parsed = duplicateDismissSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'schoolId and two different studentIds are required', meta: { field: parsed.error.issues[0]?.path[0] } });
    }
    this.logger.log(`POST /academics/students/duplicate-candidates/dismiss — schoolId=${parsed.data.schoolId}`);
    const context = this.buildContext(tenant, req);
    context.schoolId = parsed.data.schoolId;
    return this.studentsService.dismissDuplicate(parsed.data, context);
  }

  /**
   * Bulk import students from CSV data
   * POST /academics/students/import
   *
   * ACAD-6.B06 (#1263.1): `dryRun` classifies every row (up to 1000) and
   * writes nothing; `background` queues a job (up to 1000 rows, optionally
   * enrolling into `enrollInAcademicYearId`) and answers 202 with its id;
   * otherwise up to 200 rows are imported synchronously, as before. All three
   * classify rows the same way and return each row's outcome.
   */
  @Post('import')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'create' })
  @StrictBody(genericStudentImportSchema, 'students.import')
  async importStudents(
    @Body() body: GenericStudentImportDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<GenericImportResultDto | GenericImportJobAckDto> {
    this.logger.log(
      `POST /academics/students/import — schoolId=${body.schoolId} studentCount=${body.students?.length || 0} ` +
        `dryRun=${!!body.dryRun} background=${!!body.background} enrollInAcademicYearId=${body.enrollInAcademicYearId ?? 'none'}`,
    );
    const context = this.buildContext(tenant, req);
    if (body.dryRun) {
      return this.studentsService.importStudents(body.students, body.schoolId, context, { dryRun: true, enrollInAcademicYearId: body.enrollInAcademicYearId });
    }
    if (!body.background) {
      if (body.enrollInAcademicYearId) {
        throw new BadRequestException({ code: 'IMPORT_ENROLL_NEEDS_BACKGROUND', message: 'Enrolling on import runs as a background job; send background: true' });
      }
      // Placement joins one classroom at a time and cannot fit the API's 29 s.
      if (body.students.some((r) => String(r.section ?? r.sectionName ?? '').trim())) {
        throw new BadRequestException({ code: 'IMPORT_SECTION_NEEDS_BACKGROUND', message: 'Placing students in sections runs as a background job with an academic year; send background: true and enrollInAcademicYearId' });
      }
      return this.studentsService.importStudents(body.students, body.schoolId, context);
    }
    const job = await this.studentsService.startGenericImportJob(body.students, body.schoolId, context, body.enrollInAcademicYearId);
    await this.jobsDispatcher.dispatch(
      {
        jobId: job.jobId,
        jobType: 'generic_import',
        schoolId: body.schoolId,
        rows: body.students,
        enrollInAcademicYearId: body.enrollInAcademicYearId,
        run: () => this.studentsService.executeGenericImportAsync(job.jobId, body.students, body.schoolId, context, body.enrollInAcademicYearId),
      },
      context,
    );
    res.status(HttpStatus.ACCEPTED);
    return {
      jobId: job.jobId,
      status: 'queued',
      totalRows: job.totalRows,
      schoolId: job.schoolId,
      ...(job.enrollInAcademicYearId && { enrollInAcademicYearId: job.enrollInAcademicYearId }),
    };
  }

  /**
   * ACAD-6.B09 (#1263.4) — the school's generic import jobs, newest first:
   * GET /academics/students/import/jobs?schoolId=&since=&limit=&cursor=
   * The register's list (`import/iemis/jobs`) in the same shape; row outcomes
   * are read per job.
   */
  @Get('import/jobs')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'create' })
  async listGenericImportJobs(
    @Query('schoolId') schoolId: string,
    @Query('since') since: string | undefined,
    @Query('limit') limitStr: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<{ items: IemisImportJob[]; nextCursor?: string }> {
    this.logger.log(`GET /academics/students/import/jobs — schoolId=${schoolId} since=${since ?? 'none'} limit=${limitStr ?? 'default'} cursor=${cursor ? 'set' : 'none'}`);
    if (!schoolId) throw new BadRequestException('schoolId query parameter is required');
    let limit: number | undefined;
    if (limitStr !== undefined) {
      const parsed = parseInt(limitStr, 10);
      if (Number.isNaN(parsed) || parsed < 1) throw new BadRequestException('limit must be a positive integer');
      limit = parsed;
    }
    const context = this.buildContext(tenant, req);
    return this.iemisImportJobsService.list(schoolId, { since, limit, cursor }, { tenantId: context.tenantId, jwtToken: context.jwtToken }, 'generic');
  }

  /**
   * ACAD-6.B06 — a generic import job: GET /academics/students/import/jobs/:jobId?schoolId=
   * The frontend polls it until `status` is `succeeded` or `failed`; `rowOutcomes` then holds every row's outcome.
   */
  @Get('import/jobs/:jobId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'create' })
  async getGenericImportJob(
    @Param('jobId') jobId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<IemisImportJob> {
    this.logger.log(`GET /academics/students/import/jobs/${jobId}`);
    if (!schoolId) throw new BadRequestException('schoolId query parameter is required');
    const context = this.buildContext(tenant, req);
    return this.iemisImportJobsService.getGeneric(jobId, schoolId, { tenantId: context.tenantId, jwtToken: context.jwtToken });
  }

  /**
   * #1939 / C8.1 — undo a background import:
   * POST /academics/students/import/jobs/:jobId/undo { schoolId, dryRun?, fromRow? }
   * Removes only the students the job created, and only those with no
   * attendance, marks, exam records or money; every other row says why it
   * stays. One call checks a page of the job's rows; `nextFromRow` continues.
   */
  @Post('import/jobs/:jobId/undo')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'delete' })
  @StrictBody(importUndoSchema, 'students.importUndo')
  @HttpCode(HttpStatus.OK)
  async undoGenericImport(
    @Param('jobId') jobId: string,
    @Body() body: ImportUndoDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ImportUndoResultDto> {
    this.logger.log(`POST /academics/students/import/jobs/${jobId}/undo — dryRun=${!!body.dryRun} fromRow=${body.fromRow ?? 1}`);
    return this.importUndo.undo(jobId, body, this.buildContext(tenant, req));
  }

  /**
   * Bulk import students from a Nepal IEMIS CSV export.
   * POST /academics/students/import/iemis
   *
   * Body:
   *   - students: raw IEMIS rows (see `IemisRow` interface)
   *   - schoolId: destination school (must be PABSON archetype)
   *   - dryRun: if true, transform + dedup but skip DDB writes (sync 200)
   *   - enrollInAcademicYearId: optional — when set on a real (non-dryRun)
   *     import, every successfully created Student also gets a SchoolEnrollment
   *     for that academic year inside the same async job
   *
   * Behavior:
   *   - dryRun=true → synchronous 200 with the preview (succeeded/failed/skipped/findings/duplicates)
   *   - dryRun=false → 202 with `{ jobId, status:'queued', totalRows, schoolId, enrollInAcademicYearId }`.
   *     Worker runs asynchronously; client polls GET /students/import/iemis/jobs/:jobId
   *     until status is `succeeded` or `failed`.
   *
   * The 202 path solves API Gateway's 29s integration timeout — at >500 rows
   * the synchronous response was lost to a 504 even though the backend committed.
   *
   * Cap of 1000 rows per request; 779 Saraswati rows fit.
   */
  @Post('import/iemis')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'create' })
  async importStudentsIemis(
    @Body() body: IemisImportDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<
    | {
        // dryRun=true sync response
        succeeded: number;
        failed: number;
        skipped: number;
        findings: Array<{ row: number; field: string; level: 'warn' | 'error'; message: string }>;
        duplicates: Array<{ row: number; emisStudentId: string; existingStudentId: string }>;
        /** ACAD-6.B07 — students who left; the background job re-enrolls them when given a year. */
        returning: Array<{ row: number; emisStudentId?: string; existingStudentId: string }>;
      }
    | {
        // dryRun=false async ack
        jobId: string;
        status: 'queued';
        totalRows: number;
        schoolId: string;
        enrollInAcademicYearId?: string;
      }
  > {
    this.logger.log(
      `POST /academics/students/import/iemis — schoolId=${body.schoolId} rows=${body.students?.length ?? 0} ` +
        `dryRun=${!!body.dryRun} enrollInAcademicYearId=${body.enrollInAcademicYearId ?? 'none'}`,
    );
    const context = this.buildContext(tenant, req);

    if (body.dryRun) {
      return this.studentsService.importStudentsIemis(
        body.students as any,
        body.schoolId,
        context,
        { dryRun: true },
      );
    }

    // Async path. Validate row-count up front (cheap) so the client gets a
    // synchronous 400 instead of a confusingly-failed job row.
    if (!body.students || body.students.length === 0) {
      throw new BadRequestException('No student data provided');
    }

    const job = await this.iemisImportJobsService.create(
      body.schoolId,
      body.students.length,
      context,
      body.enrollInAcademicYearId,
    );

    // Fire-and-forget worker. Errors inside executeIemisImportAsync are
    // caught by markFailed; any unhandled bubble-up logs but doesn't crash
    // the controller path that has already returned 202.
    // Cost-redesign C3.11 — inline (this process, after the 202 flushes) or
    // SQS (rows staged in S3, the academics worker function), per JOBS_TRANSPORT.
    await this.jobsDispatcher.dispatch(
      {
        jobId: job.jobId,
        schoolId: body.schoolId,
        rows: body.students as any,
        enrollInAcademicYearId: body.enrollInAcademicYearId,
        run: () =>
          this.studentsService.executeIemisImportAsync(
            job.jobId,
            body.students as any,
            body.schoolId,
            context,
            body.enrollInAcademicYearId,
          ),
      },
      context,
    );

    res.status(HttpStatus.ACCEPTED);
    return {
      jobId: job.jobId,
      status: 'queued',
      totalRows: job.totalRows,
      schoolId: job.schoolId,
      enrollInAcademicYearId: job.enrollInAcademicYearId,
    };
  }

  /**
   * List IEMIS import jobs for a school, most recent first.
   * GET /academics/students/import/iemis/jobs?schoolId=...&since=...&limit=...&cursor=...
   *
   * Sprint D0a.1 (ENG-1): pilot operator visibility into historical imports.
   * Before this endpoint existed, an operator who uploaded an IEMIS XLSX and
   * navigated away from the result modal had no way to surface the warnings
   * collected in `findings[]` without the per-upload jobId in their URL
   * history. This route enumerates jobs sorted by createdAt descending so
   * warnings stay reachable across sessions.
   *
   * Defaults: limit=50, hard cap 200. Cursor is base64(offset).
   *
   * Declared before @Get('import/iemis/jobs/:jobId') to follow the
   * "more-specific path before generic path" convention used elsewhere in
   * this file. Functionally either order is fine (Express differentiates
   * 4-segment vs 5-segment paths).
   */
  @Get('import/iemis/jobs')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'create' })
  async listIemisImportJobs(
    @Query('schoolId') schoolId: string,
    @Query('since') since: string | undefined,
    @Query('limit') limitStr: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<{ items: IemisImportJob[]; nextCursor?: string }> {
    this.logger.log(
      `GET /academics/students/import/iemis/jobs — schoolId=${schoolId} since=${since ?? 'none'} ` +
        `limit=${limitStr ?? 'default'} cursor=${cursor ? 'set' : 'none'}`,
    );
    if (!schoolId) {
      throw new BadRequestException('schoolId query parameter is required');
    }
    let limit: number | undefined;
    if (limitStr !== undefined) {
      const parsed = parseInt(limitStr, 10);
      if (Number.isNaN(parsed) || parsed < 1) {
        throw new BadRequestException('limit must be a positive integer');
      }
      limit = parsed;
    }
    const context = this.buildContext(tenant, req);
    return this.iemisImportJobsService.list(
      schoolId,
      { since, limit, cursor },
      { tenantId: context.tenantId, jwtToken: context.jwtToken },
    );
  }

  /**
   * Get the status of an in-flight or completed IEMIS import job.
   * GET /academics/students/import/iemis/jobs/:jobId
   *
   * Returns the full job record. Frontend polls this every 2s while
   * `status` is `queued` or `running`; stops on `succeeded` / `failed`.
   *
   * Note this route MUST be declared before the generic `:id` routes so
   * NestJS doesn't shadow it. (Same reason `check-duplicate` lives above.)
   */
  @Get('import/iemis/jobs/:jobId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'create' })
  async getIemisImportJob(
    @Param('jobId') jobId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<IemisImportJob> {
    this.logger.log(`GET /academics/students/import/iemis/jobs/${jobId}`);
    const context = this.buildContext(tenant, req);
    const job = await this.iemisImportJobsService.get(jobId, {
      tenantId: context.tenantId,
      jwtToken: context.jwtToken,
    });
    // The permission was checked for this school only; another school's job reads as absent.
    const checked = (req as Request & { checkedSchoolId?: string }).checkedSchoolId;
    if (checked && job.schoolId !== checked) throw new NotFoundException(`IEMIS import job ${jobId} not found`);
    return job;
  }

  // ============================================
  // Student-Centric Views (MUST be defined BEFORE generic :id routes)
  // NestJS evaluates routes in definition order
  // ============================================

  /**
   * Get student profile with aggregated data
   * GET /academics/students/:id/profile?schoolId=xxx
   */
  @Get(':id/profile')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async getStudentProfile(
    @Param('id') studentId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StudentProfileDto> {
    this.logger.log(`GET /academics/students/${studentId}/profile — schoolId=${schoolId}`);
    const context = this.buildContext(tenant, req);
    return this.studentsService.getStudentProfile(studentId, context, schoolId || undefined);
  }

  /**
   * Get student enrollment history
   * GET /academics/students/:id/enrollments?schoolId=xxx
   */
  @Get(':id/enrollments')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'enrollment', action: 'view' })
  async getStudentEnrollments(
    @Param('id') studentId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<EnrollmentListResponseDto> {
    if (!schoolId) {
      throw new BadRequestException('schoolId is required');
    }
    this.logger.log(`GET /academics/students/${studentId}/enrollments — schoolId=${schoolId}`);
    const context = this.buildContext(tenant, req);
    const enrollments = await this.enrollmentService.getStudentEnrollmentHistory(studentId, context, schoolId);
    return {
      items: enrollments,
      hasMore: false,
    };
  }

  /**
   * Get student attendance summary
   * GET /academics/students/:id/attendance/summary?schoolId=xxx&academicYearId=xxx
   * NOTE: Must be before :id/attendance to match correctly
   */
  @Get(':id/attendance/summary')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'view' })
  async getStudentAttendanceSummary(
    @Param('id') studentId: string,
    @Query('schoolId') schoolId: string,
    @Query('academicYearId') academicYearId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StudentAttendanceSummaryDto> {
    this.logger.log(`GET /academics/students/${studentId}/attendance/summary — schoolId=${schoolId} academicYearId=${academicYearId || '[none]'}`);
    const context = this.buildContext(tenant, req);
    return this.attendanceService.getStudentAttendanceSummary(
      studentId,
      schoolId,
      academicYearId,
      undefined,
      undefined,
      context
    );
  }

  /**
   * Get student attendance records
   * GET /academics/students/:id/attendance?schoolId=xxx
   */
  @Get(':id/attendance')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'attendance', action: 'view' })
  async getStudentAttendance(
    @Param('id') studentId: string,
    @Query('schoolId') schoolId: string,
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<AttendanceListResponseDto> {
    this.logger.log(`GET /academics/students/${studentId}/attendance — schoolId=${schoolId} startDate=${startDate || '[none]'} endDate=${endDate || '[none]'}`);
    const context = this.buildContext(tenant, req);
    const attendanceRecords = await this.attendanceService.getStudentAttendance(
      studentId,
      startDate,
      endDate,
      context,
      schoolId,
    );
    return {
      items: attendanceRecords,
      hasMore: false,
    };
  }

  /**
   * Get sections a student is enrolled in
   * GET /academics/students/:id/sections?schoolId=xxx&academicYearId=xxx
   */
  @Get(':id/sections')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'classwork', action: 'view' })
  async getStudentSections(
    @Param('id') studentId: string,
    @Query('schoolId') schoolId: string,
    @Query('academicYearId') academicYearId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<StudentSectionResponseDto[]> {
    this.logger.log(`GET /academics/students/${studentId}/sections — schoolId=${schoolId} academicYearId=${academicYearId || '[none]'}`);
    const context = this.buildContext(tenant, req);
    return this.sectionEnrollmentService.getStudentSections(studentId, academicYearId, context, schoolId);
  }

  /**
   * Get student grades and GPA
   * GET /academics/students/:id/grades?schoolId=xxx&academicYearId=xxx&termId=xxx
   */
  @Get(':id/grades')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'grades', action: 'view' })
  async getStudentGrades(
    @Param('id') studentId: string,
    @Query('schoolId') schoolId: string,
    @Query('academicYearId') academicYearId: string,
    @Query('termId') termId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<{ studentId: string; academicYearId: string; grades: GradeResponseDto[]; gpa: GpaResult | null }> {
    this.logger.log(`GET /academics/students/${studentId}/grades — schoolId=${schoolId} academicYearId=${academicYearId || '[none]'} termId=${termId || '[none]'}`);
    const context = this.buildContext(tenant, req);

    const grades = await this.gradesService.getStudentGrades(studentId, academicYearId, context, termId, schoolId);

    let gpa: GpaResult | null = null;
    if (academicYearId && (await this.gradesService.canReadStudentGrades(studentId, context, schoolId))) {
      gpa = await this.gpaCalculatorService.calculateGpa(studentId, academicYearId, context, schoolId);
    }

    return { studentId, academicYearId, grades, gpa };
  }

  // ============================================
  // Generic Student CRUD (MUST be after specific nested routes)
  // ============================================

  /**
   * Get student by ID
   * GET /academics/students/:id?schoolId=xxx
   */

  @Get(':id')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  @SchoolFromRecord('student')
  async getStudent(
    @Param('id') studentId: string,
    @Query('schoolId') schoolId: string,
    @Query('view') view: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @CheckedSchool() checkedSchoolId?: string,
  ): Promise<StudentResponseDto | HistoricalStudentDto | StudentPresenceDto> {
    this.logger.log(`GET /academics/students/${studentId} — schoolId=${schoolId}`);
    const context = this.buildContext(tenant, req);
    if (view === 'presence') {
      return this.studentsService.getStudentPresence(studentId, context, schoolId || checkedSchoolId);
    }
    if (view !== undefined) {
      throw new BadRequestException({ code: 'UNSUPPORTED_VIEW', message: 'Use ?view=presence' });
    }
    return this.studentsService.getStudent(studentId, context, schoolId || checkedSchoolId);
  }

  /**
   * Update student
   * PATCH /academics/students/:id?schoolId=xxx
   */
  /**
   * Link a guardian to a user account (portal access)
   * POST /academics/students/:id/link-guardian?schoolId=xxx
   */
  @Post(':id/link-guardian')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  async linkGuardianToUser(
    @Param('id') studentId: string,
    @Body() body: LinkGuardianDtoZ,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<{ linked: boolean }> {
    this.logger.log(`POST /academics/students/${studentId}/link-guardian — schoolId=${schoolId} userId=${body.userId} guardianId=${body.guardianId || '[none]'} guardianEmail=[provided]`);
    const context = this.buildContext(tenant, req);
    await this.studentsService.linkGuardianToUser(
      studentId,
      body.userId,
      body.guardianId,
      body.guardianEmail,
      context,
      schoolId ?? '',
    );
    return { linked: true };
  }

  /**
   * CORE-5.B11 — repair a guardian's portal link from the guardian's email.
   * POST /academics/students/:id/guardians/:guardianId/repair-link?schoolId=xxx
   */
  @Post(':id/guardians/:guardianId/repair-link')
  @UseGuards(PermissionGuard, StudentWriteSchoolGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  async repairGuardianLink(
    @Param('id') studentId: string,
    @Param('guardianId') guardianId: string,
    @Query('schoolId') _schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<GuardianLinkResultDto> {
    this.logger.log(`POST /academics/students/${studentId}/guardians/${guardianId}/repair-link — schoolId=${_schoolId}`);
    return this.studentsService.repairGuardianLink(studentId, guardianId, this.buildContext(tenant, req));
  }

  /**
   * CORE-11.B06 (GP-10, POL-06) — create the student's portal login.
   * POST /academics/students/:id/account?schoolId=xxx
   */
  @Post(':id/account')
  @UseGuards(PermissionGuard, StudentWriteSchoolGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  async createStudentLogin(
    @Param('id') studentId: string,
    @Body() dto: CreateStudentLoginDtoZ,
    @Query('schoolId') _schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<StudentLoginResultDto> {
    this.logger.log(`POST /academics/students/${studentId}/account — schoolId=${_schoolId}`);
    return this.studentsService.createStudentLogin(studentId, dto, this.buildContext(tenant, req));
  }

  @Patch(':id')
  @UseGuards(PermissionGuard, StudentWriteSchoolGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @SchoolFromRecord('student')
  async updateStudent(
    @Param('id') studentId: string,
    @Body() updateStudentDto: UpdateStudentDtoZ,
    @Query('schoolId') _schoolId: string, // extracted by PermissionGuard
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StudentResponseDto> {
    this.logger.log(`PATCH /academics/students/${studentId} — schoolId=${_schoolId} body keys=${Object.keys(updateStudentDto).join(',')}`);
    const context = this.buildContext(tenant, req);
    return this.studentsService.updateStudent(studentId, updateStudentDto, context);
  }

  /**
   * ACAD-5.B07 (#1258.5) — a school leader marks or unmarks a test record (POL-A6).
   * PUT /academics/students/:id/test-record { schoolId, isTestRecord, reason? }
   */
  @Put(':id/test-record')
  @UseGuards(PermissionGuard, StudentWriteSchoolGuard)
  @RequirePermission({ resource: 'students', action: 'delete' })
  @StrictBody(studentTestRecordSchema, 'students.testRecord')
  async setTestRecord(
    @Param('id') studentId: string,
    @Body() dto: StudentTestRecordDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StudentResponseDto> {
    this.logger.log(`PUT /academics/students/${studentId}/test-record — isTestRecord=${dto.isTestRecord}`);
    const context = this.buildContext(tenant, req);
    context.schoolId = dto.schoolId;
    return this.studentsService.setTestRecord(studentId, dto, context);
  }

  /**
   * ACAD-5.B06 (#1258.4) — merge a duplicate record into this one, audited.
   * POST /academics/students/:id/merge { schoolId, duplicateStudentId, reason?, dryRun? }
   */
  @Post(':id/merge')
  @UseGuards(PermissionGuard, StudentWriteSchoolGuard)
  @RequirePermission({ resource: 'students', action: 'delete' })
  @StrictBody(studentMergeSchema, 'students.merge')
  async mergeStudents(
    @Param('id') studentId: string,
    @Body() dto: StudentMergeDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StudentMergeResultDto> {
    this.logger.log(`POST /academics/students/${studentId}/merge — duplicate=${dto.duplicateStudentId} dryRun=${!!dto.dryRun}`);
    const context = this.buildContext(tenant, req);
    context.schoolId = dto.schoolId;
    return this.studentMerge.merge(studentId, dto, context);
  }

  /**
   * Sprint 3 S3.7 — dedicated PATCH for the Ed-Fi descriptor subset.
   *
   * Narrower than the generic PATCH so demographic edits are audit-logged
   * without every minor PATCH spraying audit events. Body validated by
   * `studentDescriptorPatchSchema` — only Ed-Fi descriptor fields are
   * accepted (strict schema, unknown keys rejected). Emits a
   * `student.descriptor.edited` IemisAuditEvent carrying URIs + before/after
   * diff only — no PII ever leaks into the audit row.
   */
  @Patch(':id/descriptors')
  @UseGuards(PermissionGuard, StudentWriteSchoolGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @SchoolFromRecord('student')
  async updateStudentDescriptors(
    @Param('id') studentId: string,
    @Body() patch: StudentDescriptorPatchDtoZ,
    @Query('schoolId') _schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('expectedVersion') expectedVersion?: string,
  ): Promise<StudentResponseDto> {
    const fields = Object.keys(patch).filter((k) => (patch as any)[k] !== undefined);
    this.logger.log(`PATCH /academics/students/${studentId}/descriptors — schoolId=${_schoolId} fields=${fields.join(',')}`);
    const context = this.buildContext(tenant, req);
    return this.studentsService.updateStudentDescriptors(studentId, patch, context, readVersion(expectedVersion));
  }

  /**
   * Delete student (soft delete)
   * DELETE /academics/students/:id?schoolId=xxx
   */
  @Delete(':id')
  @UseGuards(PermissionGuard, StudentWriteSchoolGuard)
  @RequirePermission({ resource: 'students', action: 'delete' })
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteStudent(
    @Param('id') studentId: string,
    @Query('schoolId') _schoolId: string, // extracted by PermissionGuard
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<void> {
    this.logger.log(`DELETE /academics/students/${studentId} — schoolId=${_schoolId}`);
    const context = this.buildContext(tenant, req);
    return this.studentsService.deleteStudent(studentId, context);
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

/** `?expectedVersion=` is the record's version as the page read it; older pages send none. */
function readVersion(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new BadRequestException({ errorCode: 'EXPECTED_VERSION_INVALID', message: 'expectedVersion must be a whole number' });
  }
  return Number(raw);
}
