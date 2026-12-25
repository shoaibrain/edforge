import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import {
  createCollectorPhotoUploadSchema,
  createCollectorSchema,
  createNeverHandToSchema,
  type CollectorDto,
  type CollectorPhotoUploadResponseDto,
  type CollectorRequestsResponseDto,
  type CreateCollectorResponseDto,
  type FriendCandidatesResponseDto,
  type GateCollectorsResponseDto,
  type NeverHandToDto,
  type StudentCollectorsResponseDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import type { RequestContext } from '../common/entities';
import { sendPhoto } from '../students/student-document-photo.controller';
import {
  CollectorPhotoQueryDto,
  CollectorsSchoolQueryDto,
  CreateCollectorDto,
  CreateCollectorPhotoUploadDto,
  CreateNeverHandToDto,
  GateCollectorsQueryDto,
} from './collectors.dto';
import { CollectorsService } from './collectors.service';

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
 * #2431 — who may collect a student. Every route needs `students:view`
 * (guardians hold it); the service then narrows by relation: a guardian their
 * own child and dated entries only, the school administration the standing
 * and never-hand-to lists, a warden reads their boarders.
 */
@Controller('academics/students/:studentId')
@UseGuards(JwtAuthGuard)
export class CollectorsController {
  constructor(private readonly collectors: CollectorsService) {}

  /** GET /academics/students/:studentId/collectors?schoolId= */
  @Get('collectors')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async list(@Param('studentId') studentId: string, @Query() q: CollectorsSchoolQueryDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<StudentCollectorsResponseDto> {
    return this.collectors.list(q.schoolId, studentId, contextOf(tenant, req));
  }

  /** POST /academics/students/:studentId/collectors?schoolId= */
  @Post('collectors')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  @StrictBody(createCollectorSchema, 'students.collectors.create')
  async add(
    @Param('studentId') studentId: string,
    @Query() q: CollectorsSchoolQueryDto,
    @Body() dto: CreateCollectorDto,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<CreateCollectorResponseDto> {
    return this.collectors.add(q.schoolId, studentId, dto, contextOf(tenant, req));
  }

  /** POST /academics/students/:studentId/collectors/photo-uploads?schoolId= — a staging target for a new person's photo. */
  @Post('collectors/photo-uploads')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  @StrictBody(createCollectorPhotoUploadSchema, 'students.collectors.photo-upload')
  async photoUpload(
    @Param('studentId') studentId: string,
    @Query() q: CollectorsSchoolQueryDto,
    @Body() dto: CreateCollectorPhotoUploadDto,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<CollectorPhotoUploadResponseDto> {
    return this.collectors.createPhotoUpload(q.schoolId, studentId, dto, contextOf(tenant, req));
  }

  /** GET /academics/students/:studentId/collectors/friend-candidates?schoolId= — classmates, by one-day token. */
  @Get('collectors/friend-candidates')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async friendCandidates(@Param('studentId') studentId: string, @Query() q: CollectorsSchoolQueryDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<FriendCandidatesResponseDto> {
    return this.collectors.friendCandidates(q.schoolId, studentId, contextOf(tenant, req));
  }

  /** GET /academics/students/:studentId/collectors/:collectorId/photo?schoolId=&size=96&v= */
  @Get('collectors/:collectorId/photo')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async photo(
    @Param('studentId') studentId: string,
    @Param('collectorId') collectorId: string,
    @Query() q: CollectorPhotoQueryDto,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    sendPhoto(req, res, await this.collectors.readPhoto(q.schoolId, studentId, collectorId, q.size, contextOf(tenant, req)), q.v);
  }

  /** POST /academics/students/:studentId/collectors/:collectorId/accept?schoolId= */
  @Post('collectors/:collectorId/accept')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async accept(
    @Param('studentId') studentId: string,
    @Param('collectorId') collectorId: string,
    @Query() q: CollectorsSchoolQueryDto,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<CollectorDto> {
    return this.collectors.accept(q.schoolId, studentId, collectorId, contextOf(tenant, req));
  }

  /** DELETE /academics/students/:studentId/collectors/:collectorId?schoolId= */
  @Delete('collectors/:collectorId')
  @HttpCode(204)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async remove(
    @Param('studentId') studentId: string,
    @Param('collectorId') collectorId: string,
    @Query() q: CollectorsSchoolQueryDto,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<void> {
    await this.collectors.remove(q.schoolId, studentId, collectorId, contextOf(tenant, req));
  }

  /** GET /academics/students/:studentId/collector-requests?schoolId= — entries of other families waiting for this family. */
  @Get('collector-requests')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async requests(@Param('studentId') studentId: string, @Query() q: CollectorsSchoolQueryDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<CollectorRequestsResponseDto> {
    return this.collectors.requests(q.schoolId, studentId, contextOf(tenant, req));
  }

  /** POST /academics/students/:studentId/never-hand-to?schoolId= — administration only. */
  @Post('never-hand-to')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  @StrictBody(createNeverHandToSchema, 'students.never-hand-to.create')
  async addNeverHandTo(
    @Param('studentId') studentId: string,
    @Query() q: CollectorsSchoolQueryDto,
    @Body() dto: CreateNeverHandToDto,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<NeverHandToDto> {
    return this.collectors.addNeverHandTo(q.schoolId, studentId, dto, contextOf(tenant, req));
  }

  /** DELETE /academics/students/:studentId/never-hand-to/:entryId?schoolId= — administration only. */
  @Delete('never-hand-to/:entryId')
  @HttpCode(204)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async removeNeverHandTo(
    @Param('studentId') studentId: string,
    @Param('entryId') entryId: string,
    @Query() q: CollectorsSchoolQueryDto,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<void> {
    await this.collectors.removeNeverHandTo(q.schoolId, studentId, entryId, contextOf(tenant, req));
  }
}

/** #2431 — the gate's afternoon list: every bus rider's collectors, for the school administration. */
@Controller('academics/transport')
@UseGuards(JwtAuthGuard)
export class GateCollectorsController {
  constructor(private readonly collectors: CollectorsService) {}

  /** GET /academics/transport/collectors?schoolId=&date= */
  @Get('collectors')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async gate(@Query() q: GateCollectorsQueryDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<GateCollectorsResponseDto> {
    return this.collectors.gate(q.schoolId, q.date, contextOf(tenant, req));
  }
}
