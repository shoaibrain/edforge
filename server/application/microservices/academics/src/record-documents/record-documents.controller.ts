import { Body, Controller, Delete, Get, HttpCode, Logger, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import {
  addSchoolDocumentSchema,
  addStaffDocumentSchema,
  type AddRecordDocumentResponseDto,
  type ExpiringDocumentsResponseDto,
  type RecordDocumentListDto,
  type RecordDocumentResponseDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import {
  AddSchoolDocumentDtoZ, AddStaffDocumentDtoZ, ExpiringDocumentsQueryDtoZ, RecordDocumentQueryDtoZ,
} from '../common/dto/zod-dtos';
import type { RequestContext } from '../common/entities';
import { RecordDocumentsService } from './record-documents.service';

/**
 * #1847 (D6) — a staff member's papers. Reads are decided in the service by
 * the D0 catalog (a teacher reads their own through `self`), so the list has
 * no guard-level permission. Adding and removing needs `teachers:edit`, the
 * Principal and Vice Principal default, and the catalog narrows it per kind.
 */
@Controller('academics/staff/:staffId/documents')
@UseGuards(JwtAuthGuard)
export class StaffDocumentsController {
  private readonly logger = new Logger(StaffDocumentsController.name);

  constructor(private readonly documents: RecordDocumentsService) {}

  /** GET /academics/staff/:staffId/documents?schoolId= */
  @Get()
  async list(@Param('staffId') staffId: string, @Query() q: RecordDocumentQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<RecordDocumentListDto> {
    return this.documents.list(q.schoolId, { ownerType: 'staff', ownerId: staffId }, contextOf(tenant, req));
  }

  /** POST /academics/staff/:staffId/documents?schoolId= */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'teachers', action: 'edit' })
  @StrictBody(addStaffDocumentSchema, 'staff.documents.add')
  async add(
    @Param('staffId') staffId: string,
    @Query() q: RecordDocumentQueryDtoZ,
    @Body() dto: AddStaffDocumentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<AddRecordDocumentResponseDto> {
    this.logger.log(`POST /academics/staff/${staffId}/documents — schoolId=${q.schoolId} type=${dto.documentType}`);
    return this.documents.add(q.schoolId, { ownerType: 'staff', ownerId: staffId }, dto, contextOf(tenant, req));
  }

  /** POST /academics/staff/:staffId/documents/:documentId/complete?schoolId= */
  @Post(':documentId/complete')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'teachers', action: 'edit' })
  async complete(
    @Param('staffId') staffId: string,
    @Param('documentId') documentId: string,
    @Query() q: RecordDocumentQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<RecordDocumentResponseDto> {
    return this.documents.complete(q.schoolId, { ownerType: 'staff', ownerId: staffId }, documentId, contextOf(tenant, req));
  }

  /** DELETE /academics/staff/:staffId/documents/:documentId?schoolId= */
  @Delete(':documentId')
  @HttpCode(204)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'teachers', action: 'edit' })
  async remove(
    @Param('staffId') staffId: string,
    @Param('documentId') documentId: string,
    @Query() q: RecordDocumentQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<void> {
    this.logger.log(`DELETE /academics/staff/${staffId}/documents/${documentId} — schoolId=${q.schoolId}`);
    await this.documents.remove(q.schoolId, { ownerType: 'staff', ownerId: staffId }, documentId, contextOf(tenant, req));
  }
}

/**
 * #1847 (D6) — the school's own papers (registration, tax registration,
 * agreements) and the expiry list for staff and school papers. Reads are
 * decided in the service by the D0 catalog (the accountant reads the tax
 * registration). Adding and removing needs `education-organizations:edit`.
 */
@Controller('academics/school-documents')
@UseGuards(JwtAuthGuard)
export class SchoolDocumentsController {
  private readonly logger = new Logger(SchoolDocumentsController.name);

  constructor(private readonly documents: RecordDocumentsService) {}

  /** GET /academics/school-documents/expiring?schoolId=&withinDays= */
  @Get('expiring')
  async expiring(@Query() q: ExpiringDocumentsQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ExpiringDocumentsResponseDto> {
    return this.documents.expiring(q.schoolId, q.withinDays, contextOf(tenant, req));
  }

  /** GET /academics/school-documents?schoolId= */
  @Get()
  async list(@Query() q: RecordDocumentQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<RecordDocumentListDto> {
    return this.documents.list(q.schoolId, { ownerType: 'school', ownerId: q.schoolId }, contextOf(tenant, req));
  }

  /** POST /academics/school-documents?schoolId= */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'education-organizations', action: 'edit' })
  @StrictBody(addSchoolDocumentSchema, 'school.documents.add')
  async add(@Query() q: RecordDocumentQueryDtoZ, @Body() dto: AddSchoolDocumentDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<AddRecordDocumentResponseDto> {
    this.logger.log(`POST /academics/school-documents — schoolId=${q.schoolId} type=${dto.documentType}`);
    return this.documents.add(q.schoolId, { ownerType: 'school', ownerId: q.schoolId }, dto, contextOf(tenant, req));
  }

  /** POST /academics/school-documents/:documentId/complete?schoolId= */
  @Post(':documentId/complete')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'education-organizations', action: 'edit' })
  async complete(@Param('documentId') documentId: string, @Query() q: RecordDocumentQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<RecordDocumentResponseDto> {
    return this.documents.complete(q.schoolId, { ownerType: 'school', ownerId: q.schoolId }, documentId, contextOf(tenant, req));
  }

  /** DELETE /academics/school-documents/:documentId?schoolId= */
  @Delete(':documentId')
  @HttpCode(204)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'education-organizations', action: 'edit' })
  async remove(@Param('documentId') documentId: string, @Query() q: RecordDocumentQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<void> {
    this.logger.log(`DELETE /academics/school-documents/${documentId} — schoolId=${q.schoolId}`);
    await this.documents.remove(q.schoolId, { ownerType: 'school', ownerId: q.schoolId }, documentId, contextOf(tenant, req));
  }
}

function contextOf(tenant: TenantContext, req: Request): RequestContext {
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
