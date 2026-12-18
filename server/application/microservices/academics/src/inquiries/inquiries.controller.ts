import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import type { RequestContext } from '../common/entities';
import { InquiriesService } from './inquiries.service';
import { AddActivityDto, AdmitInquiryDto, CreateInquiryDto, InquiryListQueryDto, InquirySchoolQueryDto, UpdateInquiryDto } from './inquiry.dto';

/** #1938 (C7, slice 1) — admissions inquiries; every route answers 409 INQUIRIES_DISABLED until `acadInquiries` is on. */
@Controller('academics/inquiries')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class InquiriesController {
  constructor(private readonly inquiries: InquiriesService) {}

  @Get()
  @RequirePermission({ resource: 'inquiries', action: 'view' })
  list(@Query() q: InquiryListQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.inquiries.list(q, contextOf(t, req));
  }

  @Post()
  @RequirePermission({ resource: 'inquiries', action: 'create' })
  create(@Body() dto: CreateInquiryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.inquiries.create(dto, contextOf(t, req));
  }

  @Get('summary')
  @RequirePermission({ resource: 'inquiries', action: 'view' })
  summary(@Query() q: InquirySchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.inquiries.summary(q.schoolId, contextOf(t, req));
  }

  @Get(':inquiryId')
  @RequirePermission({ resource: 'inquiries', action: 'view' })
  get(@Param('inquiryId', ParseUUIDPipe) inquiryId: string, @Query() q: InquirySchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.inquiries.get(q.schoolId, inquiryId, contextOf(t, req));
  }

  @Patch(':inquiryId')
  @RequirePermission({ resource: 'inquiries', action: 'edit' })
  update(@Param('inquiryId', ParseUUIDPipe) inquiryId: string, @Query() q: InquirySchoolQueryDto, @Body() dto: UpdateInquiryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.inquiries.update(q.schoolId, inquiryId, dto, contextOf(t, req));
  }

  @Get(':inquiryId/activities')
  @RequirePermission({ resource: 'inquiries', action: 'view' })
  activities(@Param('inquiryId', ParseUUIDPipe) inquiryId: string, @Query() q: InquirySchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.inquiries.activities(q.schoolId, inquiryId, contextOf(t, req));
  }

  @Post(':inquiryId/activities')
  @RequirePermission({ resource: 'inquiries', action: 'edit' })
  addActivity(@Param('inquiryId', ParseUUIDPipe) inquiryId: string, @Query() q: InquirySchoolQueryDto, @Body() dto: AddActivityDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.inquiries.addActivity(q.schoolId, inquiryId, dto, contextOf(t, req));
  }

  /** Admitting needs the same permission as a direct admission. */
  @Post(':inquiryId/admit')
  @RequirePermission({ resource: 'students', action: 'create' })
  admit(@Param('inquiryId', ParseUUIDPipe) inquiryId: string, @Query() q: InquirySchoolQueryDto, @Body() dto: AdmitInquiryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.inquiries.admit(q.schoolId, inquiryId, dto, contextOf(t, req));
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
