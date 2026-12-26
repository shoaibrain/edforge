import { Body, Controller, Get, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { Request, Response } from 'express';
import { createZodDto } from 'nestjs-zod';
import {
  coverOfferActionSchema,
  coverOfferListQuerySchema,
  coverOfferSchoolQuerySchema,
  createCoverOfferSchema,
  type CoverFreeResponseDto,
  type CoverOfferListResponseDto,
  type CoverOfferResponseDto,
} from '@aibrains/shared-types';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import type { RequestContext } from '../common/entities';
import { CoverOffersService } from './cover-offers.service';

export class CoverOfferListQueryDtoZ extends createZodDto(coverOfferListQuerySchema) {}
export class CoverOfferSchoolQueryDtoZ extends createZodDto(coverOfferSchoolQuerySchema) {}
export class CreateCoverOfferDtoZ extends createZodDto(createCoverOfferSchema) {}
export class CoverOfferActionDtoZ extends createZodDto(coverOfferActionSchema) {}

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
 * #2392 — cover a class for one day. Offering, withdrawing and "who is free"
 * are the leaders' (`scheduling:edit`: tenant admin, principal, vice
 * principal; `release` is narrower, checked in the service); a teacher reads and accepts the offers made to them
 * (`scheduling:view`, then the service checks the offer names them).
 * Never cached: an accept must show at once. Off (404) until `acadCoverOffers` is on.
 */
@Controller('academics/cover-offers')
@UseGuards(JwtAuthGuard)
export class CoverOffersController {
  constructor(private readonly cover: CoverOffersService) {}

  /** GET /academics/cover-offers?schoolId=[&date=] or ?schoolId=&view=free&sectionId=&classPeriodId= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'view' })
  async list(
    @Query() q: CoverOfferListQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Res({ passthrough: true }) res?: Response,
  ): Promise<CoverOfferListResponseDto | CoverFreeResponseDto> {
    res?.setHeader('Cache-Control', 'private, no-store');
    return this.cover.list(q, contextOf(tenant, req));
  }

  /** POST /academics/cover-offers — offer a classroom's period today to free teachers. */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'edit' })
  async create(
    @Body() dto: CreateCoverOfferDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<CoverOfferResponseDto> {
    return this.cover.create(dto, contextOf(tenant, req));
  }

  /** PATCH /academics/cover-offers/:offerId?schoolId= — `{ action: 'accept' | 'withdraw' | 'release' | 'remind' | 'assign' }`. */
  @Patch(':offerId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'scheduling', action: 'view' })
  async act(
    @Param('offerId') offerId: string,
    @Query() q: CoverOfferSchoolQueryDtoZ,
    @Body() dto: CoverOfferActionDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<CoverOfferResponseDto> {
    return this.cover.act(q.schoolId, offerId, dto.action, contextOf(tenant, req), dto.version, dto.staffId);
  }
}
