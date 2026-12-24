import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import {
  createStreamCommentSchema,
  streamCommentVisibilitySchema,
  type ClassroomStreamDto,
  type StreamCommentDto,
  type StreamCommentListDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import { ClassroomStreamQueryDtoZ, CreateStreamCommentDtoZ, StreamCommentVisibilityDtoZ, StreamSchoolQueryDtoZ } from '../common/dto/zod-dtos';
import type { RequestContext } from '../common/entities';
import { ClassroomStreamService } from './stream.service';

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

/**
 * #2379 — the classroom stream. Every route needs `classwork:view`, which
 * staff, guardians and students hold (families hold no write permission, and
 * they comment); the service then decides by the caller's place in the
 * classroom who reads, comments and hides.
 */
@Controller('academics/sections/:sectionId/stream')
@UseGuards(JwtAuthGuard)
export class ClassroomStreamController {
  constructor(private readonly stream: ClassroomStreamService) {}

  /** GET /academics/sections/:sectionId/stream?schoolId=&cursor=&limit= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'classwork', action: 'view' })
  async feed(
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @Query() q: ClassroomStreamQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<ClassroomStreamDto> {
    return this.stream.feed(sectionId, q, contextOf(tenant, req));
  }

  /** GET /academics/sections/:sectionId/stream/:kind/:postId/comments?schoolId=&cursor=&limit= */
  @Get(':kind/:postId/comments')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'classwork', action: 'view' })
  async comments(
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @Param('kind') kind: string,
    @Param('postId') postId: string,
    @Query() q: ClassroomStreamQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<StreamCommentListDto> {
    return this.stream.comments(sectionId, kind, postId, q, contextOf(tenant, req));
  }

  /** POST /academics/sections/:sectionId/stream/:kind/:postId/comments?schoolId= */
  @Post(':kind/:postId/comments')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'classwork', action: 'view' })
  @StrictBody(createStreamCommentSchema, 'stream.comments.create')
  async addComment(
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @Param('kind') kind: string,
    @Param('postId') postId: string,
    @Query() q: StreamSchoolQueryDtoZ,
    @Body() dto: CreateStreamCommentDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<StreamCommentDto> {
    return this.stream.addComment(sectionId, kind, postId, q.schoolId, dto, contextOf(tenant, req));
  }

  /** DELETE /academics/sections/:sectionId/stream/:kind/:postId/comments/:commentId?schoolId= — the caller's own. */
  @Delete(':kind/:postId/comments/:commentId')
  @HttpCode(204)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'classwork', action: 'view' })
  async deleteComment(
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @Param('kind') kind: string,
    @Param('postId') postId: string,
    @Param('commentId') commentId: string,
    @Query() q: StreamSchoolQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<void> {
    await this.stream.deleteComment(sectionId, kind, postId, commentId, q.schoolId, contextOf(tenant, req));
  }

  /** PUT /academics/sections/:sectionId/stream/:kind/:postId/comments/:commentId/visibility?schoolId= — school leaders. */
  @Put(':kind/:postId/comments/:commentId/visibility')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'classwork', action: 'view' })
  @StrictBody(streamCommentVisibilitySchema, 'stream.comments.visibility')
  async setVisibility(
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @Param('kind') kind: string,
    @Param('postId') postId: string,
    @Param('commentId') commentId: string,
    @Query() q: StreamSchoolQueryDtoZ,
    @Body() dto: StreamCommentVisibilityDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<StreamCommentDto> {
    return this.stream.setHidden(sectionId, kind, postId, commentId, q.schoolId, dto.hidden, contextOf(tenant, req));
  }
}
