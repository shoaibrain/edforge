import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import {
  bookPtmSlotSchema,
  createPtmSchema,
  createPtmSlotsSchema,
  updatePtmSchema,
  updatePtmSlotSchema,
  type PtmListDto,
  type PtmResponseDto,
  type PtmSlotListDto,
  type PtmSlotResponseDto,
} from '@aibrains/shared-types';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import {
  BookPtmSlotDtoZ,
  CreatePtmDtoZ,
  CreatePtmSlotsDtoZ,
  PtmListQueryDtoZ,
  PtmSchoolQueryDtoZ,
  PtmSlotsQueryDtoZ,
  UpdatePtmDtoZ,
  UpdatePtmSlotDtoZ,
} from '../common/dto/zod-dtos';
import type { RequestContext } from '../common/entities';
import { PtmService } from './ptm.service';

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
 * #1779 — parent-teacher meetings. Every route needs `students:view`, which
 * staff, guardians and students hold; the service then decides by role.
 */
@Controller('academics/ptm')
@UseGuards(JwtAuthGuard)
export class PtmController {
  constructor(private readonly ptm: PtmService) {}

  /** GET /academics/ptm?schoolId=&from= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async list(@Query() q: PtmListQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<PtmListDto> {
    return this.ptm.list(q, contextOf(tenant, req));
  }

  /** POST /academics/ptm?schoolId= */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  @StrictBody(createPtmSchema, 'ptm.create')
  async create(@Query() q: PtmSchoolQueryDtoZ, @Body() dto: CreatePtmDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<PtmResponseDto> {
    return this.ptm.create(q.schoolId, dto, contextOf(tenant, req));
  }

  /** GET /academics/ptm/:ptmId?schoolId= */
  @Get(':ptmId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async get(@Param('ptmId') ptmId: string, @Query() q: PtmSchoolQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<PtmResponseDto> {
    return this.ptm.get(q.schoolId, ptmId, contextOf(tenant, req));
  }

  /** PATCH /academics/ptm/:ptmId?schoolId= — edit, open or close. */
  @Patch(':ptmId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  @StrictBody(updatePtmSchema, 'ptm.update')
  async update(@Param('ptmId') ptmId: string, @Query() q: PtmSchoolQueryDtoZ, @Body() dto: UpdatePtmDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<PtmResponseDto> {
    return this.ptm.update(q.schoolId, ptmId, dto, contextOf(tenant, req));
  }

  /** GET /academics/ptm/:ptmId/slots?schoolId=&teacherUserId= */
  @Get(':ptmId/slots')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async listSlots(@Param('ptmId') ptmId: string, @Query() q: PtmSlotsQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<PtmSlotListDto> {
    return this.ptm.listSlots(q.schoolId, ptmId, q.teacherUserId, contextOf(tenant, req));
  }

  /** POST /academics/ptm/:ptmId/slots?schoolId= — opens back-to-back slots. */
  @Post(':ptmId/slots')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  @StrictBody(createPtmSlotsSchema, 'ptm.slots.create')
  async createSlots(@Param('ptmId') ptmId: string, @Query() q: PtmSchoolQueryDtoZ, @Body() dto: CreatePtmSlotsDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<PtmSlotListDto> {
    return this.ptm.createSlots(q.schoolId, ptmId, dto, contextOf(tenant, req));
  }

  /** POST /academics/ptm/:ptmId/slots/:slotId/book?schoolId= */
  @Post(':ptmId/slots/:slotId/book')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  @StrictBody(bookPtmSlotSchema, 'ptm.slots.book')
  async book(
    @Param('ptmId') ptmId: string,
    @Param('slotId') slotId: string,
    @Query() q: PtmSchoolQueryDtoZ,
    @Body() dto: BookPtmSlotDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<PtmSlotResponseDto> {
    return this.ptm.book(q.schoolId, ptmId, slotId, dto, contextOf(tenant, req));
  }

  /** POST /academics/ptm/:ptmId/slots/:slotId/cancel?schoolId= */
  @Post(':ptmId/slots/:slotId/cancel')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  async cancel(@Param('ptmId') ptmId: string, @Param('slotId') slotId: string, @Query() q: PtmSchoolQueryDtoZ, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<PtmSlotResponseDto> {
    return this.ptm.cancel(q.schoolId, ptmId, slotId, contextOf(tenant, req));
  }

  /** PATCH /academics/ptm/:ptmId/slots/:slotId?schoolId= — outcome, minutes, room. */
  @Patch(':ptmId/slots/:slotId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'students', action: 'view' })
  @StrictBody(updatePtmSlotSchema, 'ptm.slots.update')
  async updateSlot(
    @Param('ptmId') ptmId: string,
    @Param('slotId') slotId: string,
    @Query() q: PtmSchoolQueryDtoZ,
    @Body() dto: UpdatePtmSlotDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<PtmSlotResponseDto> {
    return this.ptm.updateSlot(q.schoolId, ptmId, slotId, dto, contextOf(tenant, req));
  }
}
