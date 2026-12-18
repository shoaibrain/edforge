import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import {
  createNoticeSchema,
  updateNoticeSchema,
  type NoticeListDto,
  type NoticeReceiptsDto,
  type NoticeResponseDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import { CreateNoticeDtoZ, NoticeListQueryDtoZ, NoticeSchoolQueryDtoZ, UpdateNoticeDtoZ } from '../common/dto/zod-dtos';
import type { RequestContext } from '../common/entities';
import { NoticesService } from './notices.service';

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
 * #1779 — the school notice board. Every route needs `students:view`, which
 * staff, guardians and students hold; the service then decides by role:
 * leaders and office staff manage, everyone else reads what is meant for them.
 */
@Controller('academics/notices')
@UseGuards(JwtAuthGuard)
export class NoticesController {
  constructor(private readonly notices: NoticesService) {}

  /** GET /academics/notices?schoolId=&view=mine|manage */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async list(@Query() q: NoticeListQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<NoticeListDto> {
    return this.notices.list(q, contextOf(tenant, req));
  }

  /** POST /academics/notices?schoolId= */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  @StrictBody(createNoticeSchema, 'notices.create')
  async create(@Query() q: NoticeSchoolQueryDtoZ, @Body() dto: CreateNoticeDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<NoticeResponseDto> {
    return this.notices.create(q.schoolId, dto, contextOf(tenant, req));
  }

  /** GET /academics/notices/:noticeId?schoolId= — records the caller's read receipt. */
  @Get(':noticeId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async get(@Param('noticeId') noticeId: string, @Query() q: NoticeSchoolQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<NoticeResponseDto> {
    return this.notices.get(q.schoolId, noticeId, contextOf(tenant, req));
  }

  /** PATCH /academics/notices/:noticeId?schoolId= — edit, publish or withdraw. */
  @Patch(':noticeId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  @StrictBody(updateNoticeSchema, 'notices.update')
  async update(
    @Param('noticeId') noticeId: string,
    @Query() q: NoticeSchoolQueryDtoZ,
    @Body() dto: UpdateNoticeDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<NoticeResponseDto> {
    return this.notices.update(q.schoolId, noticeId, dto, contextOf(tenant, req));
  }

  /** POST /academics/notices/:noticeId/acknowledge?schoolId= — idempotent. */
  @Post(':noticeId/acknowledge')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async acknowledge(@Param('noticeId') noticeId: string, @Query() q: NoticeSchoolQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<NoticeResponseDto> {
    return this.notices.acknowledge(q.schoolId, noticeId, contextOf(tenant, req));
  }

  /** GET /academics/notices/:noticeId/receipts?schoolId= — managers only. */
  @Get(':noticeId/receipts')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async receipts(@Param('noticeId') noticeId: string, @Query() q: NoticeSchoolQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<NoticeReceiptsDto> {
    return this.notices.receipts(q.schoolId, noticeId, contextOf(tenant, req));
  }
}
