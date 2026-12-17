import { Body, Controller, Get, HttpCode, Logger, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import {
  issueDocumentSchema,
  reissueDocumentSchema,
  revokeDocumentSchema,
  type IssuedDocumentDownloadDto,
  type IssuedDocumentListDto,
  type IssuedDocumentResponseDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import { IssueDocumentDtoZ, IssuedDocumentQueryDtoZ, ReissueDocumentDtoZ, RevokeDocumentDtoZ } from '../common/dto/zod-dtos';
import type { RequestContext } from '../common/entities';
import { IssuedDocumentsService } from './issued-documents.service';

/**
 * #1858 B3 + B5 — a student's issued certificates. The guard asks for the
 * students permission; the service then allows TenantAdmin, Principal and
 * VicePrincipal at the school only.
 */
@Controller('academics/students/:studentId/issued-documents')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class IssuedDocumentsController {
  private readonly logger = new Logger(IssuedDocumentsController.name);

  constructor(private readonly documents: IssuedDocumentsService) {}

  /** GET /academics/students/:studentId/issued-documents?schoolId= */
  @Get()
  @RequirePermission({ resource: 'students', action: 'view' })
  async list(@Param('studentId') studentId: string, @Query() q: IssuedDocumentQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<IssuedDocumentListDto> {
    return this.documents.list(q.schoolId, studentId, contextOf(tenant, req));
  }

  /** POST /academics/students/:studentId/issued-documents?schoolId= */
  @Post()
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(issueDocumentSchema, 'students.issued-documents.issue')
  async issue(
    @Param('studentId') studentId: string,
    @Query() q: IssuedDocumentQueryDtoZ,
    @Body() dto: IssueDocumentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<IssuedDocumentResponseDto> {
    this.logger.log(`POST /academics/students/${studentId}/issued-documents — schoolId=${q.schoolId} type=${dto.documentType}`);
    return this.documents.issue(q.schoolId, studentId, dto, contextOf(tenant, req));
  }

  /** GET /academics/students/:studentId/issued-documents/:issuedDocumentId/download?schoolId= */
  @Get(':issuedDocumentId/download')
  @RequirePermission({ resource: 'students', action: 'view' })
  async download(
    @Param('studentId') studentId: string,
    @Param('issuedDocumentId') issuedDocumentId: string,
    @Query() q: IssuedDocumentQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<IssuedDocumentDownloadDto> {
    return this.documents.download(q.schoolId, studentId, issuedDocumentId, contextOf(tenant, req));
  }

  /** POST /academics/students/:studentId/issued-documents/:issuedDocumentId/reissue?schoolId= */
  @Post(':issuedDocumentId/reissue')
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(reissueDocumentSchema, 'students.issued-documents.reissue')
  async reissue(
    @Param('studentId') studentId: string,
    @Param('issuedDocumentId') issuedDocumentId: string,
    @Query() q: IssuedDocumentQueryDtoZ,
    @Body() dto: ReissueDocumentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<IssuedDocumentResponseDto> {
    return this.documents.reissue(q.schoolId, studentId, issuedDocumentId, dto, contextOf(tenant, req));
  }

  /** POST /academics/students/:studentId/issued-documents/:issuedDocumentId/revoke?schoolId= */
  @Post(':issuedDocumentId/revoke')
  @HttpCode(200)
  @RequirePermission({ resource: 'students', action: 'edit' })
  @StrictBody(revokeDocumentSchema, 'students.issued-documents.revoke')
  async revoke(
    @Param('studentId') studentId: string,
    @Param('issuedDocumentId') issuedDocumentId: string,
    @Query() q: IssuedDocumentQueryDtoZ,
    @Body() dto: RevokeDocumentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<IssuedDocumentResponseDto> {
    this.logger.log(`POST /academics/students/${studentId}/issued-documents/${issuedDocumentId}/revoke — schoolId=${q.schoolId}`);
    return this.documents.revoke(q.schoolId, studentId, issuedDocumentId, dto, contextOf(tenant, req));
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
