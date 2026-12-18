import { Body, Controller, Delete, Get, HttpCode, Logger, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import {
  addStudentDocumentSchema,
  studentDocumentLegalHoldSchema,
  type AddStudentDocumentResponseDto,
  type StudentDocumentListDto,
  type StudentDocumentResponseDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import { AddStudentDocumentDtoZ, StudentDocumentLegalHoldDtoZ, StudentDocumentQueryDtoZ } from '../common/dto/zod-dtos';
import type { RequestContext } from '../common/entities';
import { StudentDocumentsService } from './student-documents.service';

/** ACAD-8.B09 (#1260.5) — a student's photo, birth certificate and transfer certificate. */
@Controller('academics/students/:studentId/documents')
@UseGuards(JwtAuthGuard)
export class StudentDocumentsController {
  private readonly logger = new Logger(StudentDocumentsController.name);

  constructor(private readonly documents: StudentDocumentsService) {}

  /** GET /academics/students/:studentId/documents?schoolId= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async list(@Param('studentId') studentId: string, @Query() q: StudentDocumentQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<StudentDocumentListDto> {
    return this.documents.list(q.schoolId, studentId, contextOf(tenant, req));
  }

  /** POST /academics/students/:studentId/documents?schoolId= */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(addStudentDocumentSchema, 'students.documents.add')
  async add(
    @Param('studentId') studentId: string,
    @Query() q: StudentDocumentQueryDtoZ,
    @Body() dto: AddStudentDocumentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<AddStudentDocumentResponseDto> {
    this.logger.log(`POST /academics/students/${studentId}/documents — schoolId=${q.schoolId} type=${dto.documentType}`);
    return this.documents.add(q.schoolId, studentId, dto, contextOf(tenant, req));
  }

  /** POST /academics/students/:studentId/documents/:documentId/complete?schoolId= */
  @Post(':documentId/complete')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  async complete(
    @Param('studentId') studentId: string,
    @Param('documentId') documentId: string,
    @Query() q: StudentDocumentQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<StudentDocumentResponseDto> {
    return this.documents.complete(q.schoolId, studentId, documentId, contextOf(tenant, req));
  }

  /** #1850 — PUT /academics/students/:studentId/documents/:documentId/legal-hold?schoolId= (TenantAdmin or Principal). */
  @Put(':documentId/legal-hold')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(studentDocumentLegalHoldSchema, 'students.documents.legal_hold')
  async legalHold(
    @Param('studentId') studentId: string,
    @Param('documentId') documentId: string,
    @Query() q: StudentDocumentQueryDtoZ,
    @Body() dto: StudentDocumentLegalHoldDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<StudentDocumentResponseDto> {
    this.logger.log(`PUT /academics/students/${studentId}/documents/${documentId}/legal-hold — schoolId=${q.schoolId} hold=${dto.legalHold}`);
    return this.documents.setLegalHold(q.schoolId, studentId, documentId, dto, contextOf(tenant, req));
  }

  /** #1845 — POST /academics/students/:studentId/documents/:documentId/replace?schoolId= (a new file for the same kind; the old one is removed). */
  @Post(':documentId/replace')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(addStudentDocumentSchema, 'students.documents.replace')
  async replace(
    @Param('studentId') studentId: string,
    @Param('documentId') documentId: string,
    @Query() q: StudentDocumentQueryDtoZ,
    @Body() dto: AddStudentDocumentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<AddStudentDocumentResponseDto> {
    this.logger.log(`POST /academics/students/${studentId}/documents/${documentId}/replace — schoolId=${q.schoolId} type=${dto.documentType}`);
    return this.documents.replace(q.schoolId, studentId, documentId, dto, contextOf(tenant, req));
  }

  /** #1845 — POST /academics/students/:studentId/documents/:documentId/restore?schoolId= (within the recycle window). */
  @Post(':documentId/restore')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  async restore(
    @Param('studentId') studentId: string,
    @Param('documentId') documentId: string,
    @Query() q: StudentDocumentQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<StudentDocumentResponseDto> {
    this.logger.log(`POST /academics/students/${studentId}/documents/${documentId}/restore — schoolId=${q.schoolId}`);
    return this.documents.restore(q.schoolId, studentId, documentId, contextOf(tenant, req));
  }

  /** DELETE /academics/students/:studentId/documents/:documentId?schoolId= */
  @Delete(':documentId')
  @HttpCode(204)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'edit' })
  async remove(
    @Param('studentId') studentId: string,
    @Param('documentId') documentId: string,
    @Query() q: StudentDocumentQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<void> {
    this.logger.log(`DELETE /academics/students/${studentId}/documents/${documentId} — schoolId=${q.schoolId}`);
    await this.documents.remove(q.schoolId, studentId, documentId, contextOf(tenant, req));
  }
}

export function contextOf(tenant: TenantContext, req: Request): RequestContext {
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
