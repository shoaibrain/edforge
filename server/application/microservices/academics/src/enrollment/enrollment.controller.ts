/**
 * Enrollment Controller - Student enrollment endpoints
 */

import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
  Res,
  Header,
  Logger,
  BadRequestException,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { EnrollmentService, type CloseYearResult } from './enrollment.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext, RequirePermission } from '@app/auth';
import { AcademicAggregatesStaffOnlyGuard } from '../common/guards/academic-aggregates-staff-only.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { EnrollmentExportGuard } from './enrollment-export.guard';
import { EnrollmentResponseDto, EnrollmentSummaryDto, markNoShowSchema, reEnrollStudentSchema, type MarkNoShowDto, type MovementsResponseDto } from '@aibrains/shared-types';
import { StrictBody } from '../common/dto/strict-body';
import {
  CreateEnrollmentDtoZ,
  UpdateEnrollmentDtoZ,
  WithdrawStudentDtoZ,
  TransferStudentDtoZ,
  CloseYearDtoZ,
  ReEnrollStudentDtoZ,
  MovementsQueryDtoZ,
} from '../common/dto/zod-dtos';
import { RequestContext } from '../common/entities';
import { IssuedDocumentsService } from '../issued-documents/issued-documents.service';
import type { TransferCertificateDto } from '@aibrains/shared-types';

// Type alias for list responses
interface EnrollmentListResponseDto {
  items: EnrollmentResponseDto[];
  lastEvaluatedKey?: string;
  hasMore: boolean;
}

@Controller('academics')
@UseGuards(JwtAuthGuard)
export class EnrollmentController {
  private readonly logger = new Logger(EnrollmentController.name);

  constructor(
    private readonly enrollmentService: EnrollmentService,
    private readonly issuedDocuments: IssuedDocumentsService,
  ) {}

  /**
   * A leaving that asks for its transfer certificate without typing a number:
   * the right to issue is checked before the student is recorded as left, and
   * the paper is made after. If only the paper fails, the leaving stands and
   * the certificate is issued from the student's documents.
   */
  private async leaveWithCertificate(
    schoolId: string,
    studentId: string,
    leaving: { date: string; reason: string; certificate?: TransferCertificateDto },
    context: RequestContext,
    record: () => Promise<EnrollmentResponseDto>,
  ): Promise<EnrollmentResponseDto> {
    const tc = leaving.certificate;
    if (!tc || tc.transferCertificateNumber) return record();
    const { client, role } = await this.issuedDocuments.beforeLeaving(schoolId, studentId, leaving.date, tc.issueDate, context);
    const result = await record();
    try {
      const paper = await this.issuedDocuments.issueFor(client, role, schoolId, studentId, {
        documentType: 'transfer_certificate',
        issuedOn: tc.issueDate,
        leavingDate: leaving.date,
        leavingReason: leaving.reason.slice(0, 200),
        ...(tc.conduct && { conduct: tc.conduct }),
        ...(tc.remarks && { remarks: tc.remarks }),
        ...(tc.duesOverrideReason && { duesOverrideReason: tc.duesOverrideReason }),
      }, context);
      return { ...result, transferCertificateNumber: paper.serialNumber, transferCertificateIssueDate: paper.issuedOn };
    } catch (error) {
      const code = (error as { response?: { code?: string } }).response?.code ?? 'TRANSFER_CERTIFICATE_NOT_ISSUED';
      this.logger.error(`Leaving recorded without its certificate: schoolId=${schoolId} code=${code}`);
      return { ...result, transferCertificateError: code };
    }
  }

  /**
   * Create enrollment
   * POST /academics/enrollments
   */
  @Post('enrollments')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'enrollment', action: 'create' })
  async createEnrollment(
    @Body() createEnrollmentDto: CreateEnrollmentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<EnrollmentResponseDto> {
    this.logger.log(`POST /academics/enrollments — schoolId=${createEnrollmentDto.schoolId} yearId=${createEnrollmentDto.academicYearId} studentId=${createEnrollmentDto.studentId}`);
    const context = this.buildContext(tenant, req);
    return this.enrollmentService.createEnrollment(createEnrollmentDto, context);
  }

  /**
   * List enrollments for a school/year
   * GET /academics/schools/:schoolId/years/:yearId/enrollments
   */
  @Get('schools/:schoolId/years/:yearId/enrollments')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'enrollment', action: 'view' })
  async listEnrollments(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @Query('gradeLevel') gradeLevel: string,
    @Query('status') status: string,
    @Query('search') search: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<EnrollmentListResponseDto> {
    this.logger.log(`GET /academics/schools/${schoolId}/years/${yearId}/enrollments — gradeLevel=${gradeLevel || 'all'} status=${status || 'all'} limit=${limit || '50'} cursor=${cursor ? '[provided]' : '[none]'}`);
    const context = this.buildContext(tenant, req);
    context.schoolId = schoolId;

    const result = await this.enrollmentService.listEnrollments(
      schoolId,
      yearId,
      context,
      limit ? parseInt(limit, 10) : 50,
      cursor,
      { gradeLevel, status, search }
    );

    return {
      items: result.items,
      lastEvaluatedKey: result.lastEvaluatedKey,
      hasMore: result.hasMore,
      ...(result.partial ? { partial: true } : {}),
    };
  }

  /**
   * ACAD-5.B12 — entries and exits between two dates.
   * GET /academics/schools/:schoolId/movements?from&to&limit&cursor
   */
  @Get('schools/:schoolId/movements')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'enrollment', action: 'view' })
  async listMovements(
    @Param('schoolId') schoolId: string,
    @Query() query: MovementsQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<MovementsResponseDto> {
    this.logger.log(`GET /academics/schools/${schoolId}/movements — from=${query.from} to=${query.to}`);
    return this.enrollmentService.listMovements(schoolId, query, this.buildContext(tenant, req));
  }

  /**
   * Get enrollment summary for a school
   * GET /academics/schools/:schoolId/years/:yearId/enrollments/summary
   */
  @Get('schools/:schoolId/years/:yearId/enrollments/summary')
  @UseGuards(PermissionGuard, AcademicAggregatesStaffOnlyGuard)
  @RequirePermission({ resource: 'enrollment', action: 'view' })
  @Header('Cache-Control', 'private, no-store')
  async getEnrollmentSummary(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @Query('since') since: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<EnrollmentSummaryDto> {
    this.logger.log(`GET /academics/schools/${schoolId}/years/${yearId}/enrollments/summary`);
    if (since !== undefined && since !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(since)) {
      throw new BadRequestException({ code: 'INVALID_DATE', message: 'since must be YYYY-MM-DD', meta: { fields: ['since'] } });
    }
    const context = this.buildContext(tenant, req);
    return this.enrollmentService.getEnrollmentSummary(schoolId, yearId, context, since || undefined);
  }

  /**
   * Get student enrollment history
   * GET /academics/students/:studentId/enrollment?schoolId=xxx
   */
  @Get('students/:studentId/enrollment')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'enrollment', action: 'view' })
  async getStudentEnrollmentHistory(
    @Param('studentId') studentId: string,
    @Query('schoolId') schoolId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<EnrollmentResponseDto[]> {
    if (!schoolId) {
      throw new BadRequestException('schoolId is required');
    }
    this.logger.log(`GET /academics/students/${studentId}/enrollment — schoolId=${schoolId || '[none]'}`);
    const context = this.buildContext(tenant, req);
    return this.enrollmentService.getStudentEnrollmentHistory(studentId, context, schoolId);
  }

  /**
   * Get specific enrollment
   * GET /academics/schools/:schoolId/years/:yearId/students/:studentId/enrollment
   */
  @Get('schools/:schoolId/years/:yearId/students/:studentId/enrollment')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'enrollment', action: 'view' })
  async getEnrollment(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @Param('studentId') studentId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<EnrollmentResponseDto> {
    this.logger.log(`GET /academics/schools/${schoolId}/years/${yearId}/students/${studentId}/enrollment`);
    const context = this.buildContext(tenant, req);
    return this.enrollmentService.getEnrollment(schoolId, yearId, studentId, context);
  }

  /**
   * Update enrollment
   * PATCH /academics/schools/:schoolId/years/:yearId/students/:studentId/enrollment
   */
  @Patch('schools/:schoolId/years/:yearId/students/:studentId/enrollment')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'enrollment', action: 'edit' })
  async updateEnrollment(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @Param('studentId') studentId: string,
    @Body() updateEnrollmentDto: UpdateEnrollmentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<EnrollmentResponseDto> {
    this.logger.log(`PATCH /academics/schools/${schoolId}/years/${yearId}/students/${studentId}/enrollment — bodyKeys=${Object.keys(updateEnrollmentDto).join(',')}`);
    const context = this.buildContext(tenant, req);
    return this.enrollmentService.updateEnrollment(
      schoolId, yearId, studentId, updateEnrollmentDto, context
    );
  }

  /**
   * Withdraw student
   * POST /academics/schools/:schoolId/years/:yearId/students/:studentId/withdraw
   */
  @Post('schools/:schoolId/years/:yearId/students/:studentId/withdraw')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'enrollment', action: 'edit' })
  async withdrawStudent(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @Param('studentId') studentId: string,
    @Body() withdrawDto: WithdrawStudentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<EnrollmentResponseDto> {
    this.logger.log(`POST /academics/schools/${schoolId}/years/${yearId}/students/${studentId}/withdraw — bodyKeys=${Object.keys(withdrawDto).join(',')}`);
    const context = this.buildContext(tenant, req);
    return this.leaveWithCertificate(
      schoolId, studentId,
      { date: withdrawDto.withdrawalDate, reason: withdrawDto.reason, certificate: withdrawDto.transferCertificate },
      context,
      () => this.enrollmentService.withdrawStudent(schoolId, yearId, studentId, withdrawDto, context),
    );
  }

  /**
   * ACAD-5.B04 — re-enroll a student who left, on the same record.
   * POST /academics/schools/:schoolId/years/:yearId/students/:studentId/re-enroll
   */
  @Post('schools/:schoolId/years/:yearId/students/:studentId/re-enroll')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'enrollment', action: 'create' })
  @StrictBody(reEnrollStudentSchema, 'enrollment.reEnroll')
  async reEnrollStudent(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @Param('studentId') studentId: string,
    @Body() dto: ReEnrollStudentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<EnrollmentResponseDto> {
    this.logger.log(`POST /academics/schools/${schoolId}/years/${yearId}/students/${studentId}/re-enroll`);
    const context = this.buildContext(tenant, req);
    return this.enrollmentService.reEnrollStudent(schoolId, yearId, studentId, dto, context);
  }

  /**
   * Transfer student
   * POST /academics/schools/:schoolId/years/:yearId/students/:studentId/transfer
   */
  @Post('schools/:schoolId/years/:yearId/students/:studentId/transfer')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'enrollment', action: 'edit' })
  async transferStudent(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @Param('studentId') studentId: string,
    @Body() transferDto: TransferStudentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<EnrollmentResponseDto> {
    this.logger.log(`POST /academics/schools/${schoolId}/years/${yearId}/students/${studentId}/transfer — bodyKeys=${Object.keys(transferDto).join(',')}`);
    const context = this.buildContext(tenant, req);
    return this.leaveWithCertificate(
      schoolId, studentId,
      { date: transferDto.effectiveDate, reason: transferDto.transferReason || 'Transferred', certificate: transferDto.transferCertificate },
      context,
      () => this.enrollmentService.transferStudent(schoolId, yearId, studentId, transferDto, context),
    );
  }

  /**
   * Mark enrollment as no-show
   * POST /academics/schools/:schoolId/years/:yearId/students/:studentId/no-show
   */
  @Post('schools/:schoolId/years/:yearId/students/:studentId/no-show')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'enrollment', action: 'edit' })
  async markNoShow(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @Param('studentId') studentId: string,
    @Body() body: MarkNoShowDto | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<EnrollmentResponseDto> {
    this.logger.log(`POST /academics/schools/${schoolId}/years/${yearId}/students/${studentId}/no-show — reason=${body?.exitWithdrawTypeDescriptor ? '[provided]' : '[default]'}`);
    // The route took no body before ACAD-5.B11; an absent body stays valid.
    const parsed = markNoShowSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid no-show body', meta: { fields: parsed.error.issues.map((i) => i.path.join('.')) } });
    }
    const context = this.buildContext(tenant, req);
    return this.enrollmentService.markNoShow(schoolId, yearId, studentId, context, parsed.data);
  }

  /**
   * Close all open enrollments for a completed academic year
   * POST /academics/schools/:schoolId/years/:yearId/enrollments/close-year
   */
  @Post('schools/:schoolId/years/:yearId/enrollments/close-year')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'enrollment', action: 'edit' })
  async closeAcademicYearEnrollments(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @Body() body: CloseYearDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<CloseYearResult> {
    this.logger.log(`POST /academics/schools/${schoolId}/years/${yearId}/enrollments/close-year — lastDayOfSchool=${body.lastDayOfSchool} dryRun=${body.dryRun === true}`);
    const context = this.buildContext(tenant, req);
    return this.enrollmentService.closeAcademicYearEnrollments(
      schoolId, yearId, body.lastDayOfSchool, context, { dryRun: body.dryRun === true },
    );
  }

  /**
   * Export enrollments as CSV
   * GET /academics/schools/:schoolId/years/:yearId/enrollments/export
   */
  @Get('schools/:schoolId/years/:yearId/enrollments/export')
  @UseGuards(PermissionGuard, EnrollmentExportGuard)
  @RequirePermission({ resource: 'enrollment', action: 'view' })
  @Header('Content-Type', 'text/csv')
  async exportEnrollments(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    this.logger.log(`GET /academics/schools/${schoolId}/years/${yearId}/enrollments/export`);
    const context = this.buildContext(tenant, req);
    const csv = await this.enrollmentService.exportEnrollments(schoolId, yearId, context);
    res.setHeader('Content-Disposition', `attachment; filename="enrollments-${schoolId}-${yearId}.csv"`);
    res.send(csv);
  }

  /**
   * Get calendars for a school/year (placeholder - proxies to Identity service academic year data)
   * GET /academics/schools/:schoolId/academic-years/:yearId/calendars
   */
  @Get('schools/:schoolId/academic-years/:yearId/calendars')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'enrollment', action: 'view' })
  async getCalendars(
    @Param('schoolId') schoolId: string,
    @Param('yearId') yearId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<{ schoolId: string; academicYearId: string; calendars: any[] }> {
    this.logger.log(`GET /academics/schools/${schoolId}/academic-years/${yearId}/calendars`);
    const context = this.buildContext(tenant, req);
    const enrollment = await this.enrollmentService.getEnrollmentSummary(schoolId, yearId, context);
    return {
      schoolId,
      academicYearId: yearId,
      calendars: [{
        code: 'default',
        name: `${enrollment.academicYearName || yearId} Calendar`,
        schoolId,
        academicYearId: yearId,
      }],
    };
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
