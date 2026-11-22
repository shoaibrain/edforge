import { Body, Controller, Delete, Get, HttpCode, Logger, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import {
  addClassworkAttachmentSchema,
  type AddClassworkAttachmentResponseDto,
  type ClassworkAttachmentListDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { SectionStaffWrite } from '../common/decorators/section-staff-write.decorator';
import { StrictBody } from '../common/dto/strict-body';
import { AddClassworkAttachmentDtoZ, ClassworkItemScopeQueryDtoZ } from '../common/dto/zod-dtos';
import type { RequestContext } from '../common/entities';
import { ClassworkAttachmentsService } from './classwork-attachments.service';

/** ACAD-8.B08 (#1252.5) — files and links on a classwork item. */
@Controller('academics/classwork/:itemId/attachments')
@UseGuards(JwtAuthGuard)
export class ClassworkAttachmentsController {
  private readonly logger = new Logger(ClassworkAttachmentsController.name);

  constructor(private readonly attachments: ClassworkAttachmentsService) {}

  /** GET /academics/classwork/:itemId/attachments?schoolId=&sectionId= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'view' })
  async list(@Param('itemId') itemId: string, @Query() q: ClassworkItemScopeQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<ClassworkAttachmentListDto> {
    return this.attachments.list(q.schoolId, q.sectionId, itemId, contextOf(tenant, req));
  }

  /** POST /academics/classwork/:itemId/attachments?schoolId=&sectionId= */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  @SectionStaffWrite()
  @StrictBody(addClassworkAttachmentSchema, 'classwork.attachments.add')
  async add(
    @Param('itemId') itemId: string,
    @Query() q: ClassworkItemScopeQueryDtoZ,
    @Body() dto: AddClassworkAttachmentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<AddClassworkAttachmentResponseDto> {
    this.logger.log(`POST /academics/classwork/${itemId}/attachments — schoolId=${q.schoolId} sectionId=${q.sectionId} kind=${dto.kind}`);
    return this.attachments.add(q.schoolId, q.sectionId, itemId, dto, contextOf(tenant, req));
  }

  /** POST /academics/classwork/:itemId/attachments/:attachmentId/complete?schoolId=&sectionId= */
  @Post(':attachmentId/complete')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  @SectionStaffWrite()
  async complete(
    @Param('itemId') itemId: string,
    @Param('attachmentId') attachmentId: string,
    @Query() q: ClassworkItemScopeQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<AddClassworkAttachmentResponseDto> {
    return this.attachments.complete(q.schoolId, q.sectionId, itemId, attachmentId, contextOf(tenant, req));
  }

  /** DELETE /academics/classwork/:itemId/attachments/:attachmentId?schoolId=&sectionId= */
  @Delete(':attachmentId')
  @HttpCode(204)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  @SectionStaffWrite()
  async remove(
    @Param('itemId') itemId: string,
    @Param('attachmentId') attachmentId: string,
    @Query() q: ClassworkItemScopeQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<void> {
    this.logger.log(`DELETE /academics/classwork/${itemId}/attachments/${attachmentId} — schoolId=${q.schoolId} sectionId=${q.sectionId}`);
    await this.attachments.remove(q.schoolId, q.sectionId, itemId, attachmentId, contextOf(tenant, req));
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
