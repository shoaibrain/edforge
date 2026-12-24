import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import type { RequestContext } from '../common/entities';
import { HealthRoomService } from './health-room.service';
import {
  AcknowledgeHealthVisitDto, CreateHealthVisitDto, HealthDayQueryDto, HealthFamilyQueryDto, HealthPresenceQueryDto, HealthSchoolQueryDto,
  UpdateHealthVisitDto, VoidHealthVisitDto,
  acknowledgeHealthVisitSchema, createHealthVisitSchema, updateHealthVisitSchema, voidHealthVisitSchema,
  type FamilyHealthVisit, type HealthDay, type HealthPresence, type HealthVisit,
} from './health-room.dto';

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
 * #2384 — the health room. Staff routes need a `health-records:*` permission;
 * the service then decides which view the role gets. A teacher's presence
 * route and the two family routes are signed-in only (a teacher and a parent
 * hold no health permission) and are narrowed in the service; they are listed
 * in scripts/audit/authz-allowlist.txt.
 */
@Controller('academics/health-room')
@UseGuards(JwtAuthGuard)
export class HealthRoomController {
  constructor(private readonly healthRoom: HealthRoomService) {}

  /** GET /academics/health-room?schoolId=&date= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'health-records', action: 'view' })
  async day(@Query() q: HealthDayQueryDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<HealthDay> {
    return this.healthRoom.day(q, contextOf(tenant, req));
  }

  /** GET /academics/health-room/presence?schoolId=&sectionId= */
  @Get('presence')
  async presence(@Query() q: HealthPresenceQueryDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<HealthPresence> {
    return this.healthRoom.presence(q, contextOf(tenant, req));
  }

  /** GET /academics/health-room/family?studentId= */
  @Get('family')
  async familyList(@Query() q: HealthFamilyQueryDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<{ items: FamilyHealthVisit[] }> {
    return this.healthRoom.familyList(q.studentId, contextOf(tenant, req));
  }

  @Post('visits')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'health-records', action: 'create' })
  @StrictBody(createHealthVisitSchema, 'health_room.create')
  async create(@Body() dto: CreateHealthVisitDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<HealthVisit> {
    return this.healthRoom.create(dto, contextOf(tenant, req));
  }

  /** GET /academics/health-room/visits/:visitId?schoolId= */
  @Get('visits/:visitId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'health-records', action: 'view' })
  async get(@Param('visitId', ParseUUIDPipe) visitId: string, @Query() q: HealthSchoolQueryDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<HealthVisit> {
    return this.healthRoom.get(q.schoolId, visitId, contextOf(tenant, req));
  }

  @Patch('visits/:visitId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'health-records', action: 'edit' })
  @StrictBody(updateHealthVisitSchema, 'health_room.update')
  async update(@Param('visitId', ParseUUIDPipe) visitId: string, @Body() dto: UpdateHealthVisitDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<HealthVisit> {
    return this.healthRoom.update(visitId, dto, contextOf(tenant, req));
  }

  @Post('visits/:visitId/void')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'health-records', action: 'edit' })
  @StrictBody(voidHealthVisitSchema, 'health_room.void')
  async voidVisit(@Param('visitId', ParseUUIDPipe) visitId: string, @Body() dto: VoidHealthVisitDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<HealthVisit> {
    return this.healthRoom.voidVisit(visitId, dto, contextOf(tenant, req));
  }

  @Post('visits/:visitId/acknowledge')
  @StrictBody(acknowledgeHealthVisitSchema, 'health_room.acknowledge')
  async acknowledge(@Param('visitId', ParseUUIDPipe) visitId: string, @Body() dto: AcknowledgeHealthVisitDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<FamilyHealthVisit> {
    return this.healthRoom.acknowledge(visitId, dto.studentId, contextOf(tenant, req));
  }
}
