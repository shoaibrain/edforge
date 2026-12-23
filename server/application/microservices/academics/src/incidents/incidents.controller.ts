import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { StrictBody } from '../common/dto/strict-body';
import { ResidenceWardenAccess } from '../common/decorators/residence-warden-access.decorator';
import type { RequestContext } from '../common/entities';
import { IncidentsService } from './incidents.service';
import {
  AcknowledgeIncidentDto, CloseIncidentDto, CreateIncidentDto, FamilyIncidentQueryDto, IncidentListQueryDto, IncidentNoteDto, IncidentSchoolQueryDto,
  TellFamilyDto, UpdateIncidentDto,
  acknowledgeIncidentSchema, closeIncidentSchema, createIncidentSchema, incidentNoteSchema, tellFamilySchema, updateIncidentSchema,
  type FamilyIncident, type FamilyIncidentListResponse, type Incident, type IncidentListResponse,
} from './incident.dto';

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
 * #2419 — incidents. Staff routes need an `incidents:*` permission (a warden
 * of a residence at the school also passes the reading, reporting and note
 * routes); the family routes need `incidents:view` at any school, and the
 * service binds them to the caller's own child. The service decides what each
 * caller sees. The family routes are declared first so `family` is never read
 * as an incident id.
 */
@Controller('academics/incidents')
@UseGuards(JwtAuthGuard)
export class IncidentsController {
  constructor(private readonly incidents: IncidentsService) {}

  /** GET /academics/incidents/family?studentId= */
  @Get('family')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'incidents', action: 'view', allowAnySchool: true })
  async familyList(@Query() q: FamilyIncidentQueryDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<FamilyIncidentListResponse> {
    return this.incidents.familyList(q.studentId, contextOf(tenant, req));
  }

  /** POST /academics/incidents/:incidentId/acknowledge */
  @Post(':incidentId/acknowledge')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'incidents', action: 'view', allowAnySchool: true })
  @StrictBody(acknowledgeIncidentSchema, 'incidents.acknowledge')
  async acknowledge(@Param('incidentId', ParseUUIDPipe) incidentId: string, @Body() dto: AcknowledgeIncidentDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<FamilyIncident> {
    return this.incidents.acknowledge(incidentId, dto.studentId, contextOf(tenant, req));
  }

  /** POST /academics/incidents */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'incidents', action: 'create' })
  @ResidenceWardenAccess()
  @StrictBody(createIncidentSchema, 'incidents.create')
  async create(@Body() dto: CreateIncidentDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<Incident> {
    return this.incidents.create(dto, contextOf(tenant, req));
  }

  /** GET /academics/incidents?schoolId=&studentId=&sectionId=&status=&cursor= */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'incidents', action: 'view' })
  @ResidenceWardenAccess()
  async list(@Query() q: IncidentListQueryDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<IncidentListResponse> {
    return this.incidents.list(q, contextOf(tenant, req));
  }

  /** GET /academics/incidents/:incidentId?schoolId= */
  @Get(':incidentId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'incidents', action: 'view' })
  @ResidenceWardenAccess()
  async get(@Param('incidentId', ParseUUIDPipe) incidentId: string, @Query() q: IncidentSchoolQueryDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<Incident> {
    return this.incidents.get(q.schoolId, incidentId, contextOf(tenant, req));
  }

  /** PATCH /academics/incidents/:incidentId — the reporter, until it is closed. */
  @Patch(':incidentId')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'incidents', action: 'edit' })
  @ResidenceWardenAccess()
  @StrictBody(updateIncidentSchema, 'incidents.update')
  async update(@Param('incidentId', ParseUUIDPipe) incidentId: string, @Body() dto: UpdateIncidentDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<Incident> {
    return this.incidents.update(incidentId, dto, contextOf(tenant, req));
  }

  /** POST /academics/incidents/:incidentId/notes — "what we did"; after close, a correction with a reason. */
  @Post(':incidentId/notes')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'incidents', action: 'edit' })
  @ResidenceWardenAccess()
  @StrictBody(incidentNoteSchema, 'incidents.note')
  async addNote(@Param('incidentId', ParseUUIDPipe) incidentId: string, @Body() dto: IncidentNoteDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<Incident> {
    return this.incidents.addNote(incidentId, dto, contextOf(tenant, req));
  }

  /** POST /academics/incidents/:incidentId/close */
  @Post(':incidentId/close')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'incidents', action: 'manage' })
  @StrictBody(closeIncidentSchema, 'incidents.close')
  async close(@Param('incidentId', ParseUUIDPipe) incidentId: string, @Body() dto: CloseIncidentDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<Incident> {
    return this.incidents.close(incidentId, dto, contextOf(tenant, req));
  }

  /** POST /academics/incidents/:incidentId/tell-family — one child per call. */
  @Post(':incidentId/tell-family')
  @UseGuards(PermissionGuard)
  @RequirePermission({ resource: 'incidents', action: 'manage' })
  @StrictBody(tellFamilySchema, 'incidents.tell_family')
  async tellFamily(@Param('incidentId', ParseUUIDPipe) incidentId: string, @Body() dto: TellFamilyDto, @TenantCredentials() tenant: TenantContext, @Req() req: Request): Promise<Incident> {
    return this.incidents.tellFamily(incidentId, dto, contextOf(tenant, req));
  }
}
