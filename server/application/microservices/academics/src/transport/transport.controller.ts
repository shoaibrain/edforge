import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import type { RequestContext } from '../common/entities';
import { TransportService } from './transport.service';
import { AssignTransportDto, CreateRouteDto, CreateVehicleDto, TransportRidersQueryDto, TransportSchoolQueryDto, UpdateRouteDto, UpdateVehicleDto } from './transport.dto';

/** #1935 (C4.2, slice 1) — vehicles, routes and riders; every route answers 409 TRANSPORT_DISABLED until `acadTransport` is on. */
@Controller('academics/transport')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TransportController {
  constructor(private readonly transport: TransportService) {}

  @Get('vehicles')
  @RequirePermission({ resource: 'transport', action: 'view' })
  vehicles(@Query() q: TransportSchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.transport.vehicles(q.schoolId, contextOf(t, req));
  }

  @Post('vehicles')
  @RequirePermission({ resource: 'transport', action: 'manage' })
  createVehicle(@Body() dto: CreateVehicleDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.transport.createVehicle(dto, contextOf(t, req));
  }

  @Patch('vehicles/:vehicleId')
  @RequirePermission({ resource: 'transport', action: 'manage' })
  updateVehicle(@Param('vehicleId', ParseUUIDPipe) vehicleId: string, @Query() q: TransportSchoolQueryDto, @Body() dto: UpdateVehicleDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.transport.updateVehicle(q.schoolId, vehicleId, dto, contextOf(t, req));
  }

  @Get('routes')
  @RequirePermission({ resource: 'transport', action: 'view' })
  routes(@Query() q: TransportSchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.transport.routes(q.schoolId, contextOf(t, req));
  }

  @Post('routes')
  @RequirePermission({ resource: 'transport', action: 'manage' })
  createRoute(@Body() dto: CreateRouteDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.transport.createRoute(dto, contextOf(t, req));
  }

  @Get('routes/:routeId')
  @RequirePermission({ resource: 'transport', action: 'view' })
  route(@Param('routeId', ParseUUIDPipe) routeId: string, @Query() q: TransportSchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.transport.route(q.schoolId, routeId, contextOf(t, req));
  }

  @Patch('routes/:routeId')
  @RequirePermission({ resource: 'transport', action: 'manage' })
  updateRoute(@Param('routeId', ParseUUIDPipe) routeId: string, @Query() q: TransportSchoolQueryDto, @Body() dto: UpdateRouteDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.transport.updateRoute(q.schoolId, routeId, dto, contextOf(t, req));
  }

  @Get('routes/:routeId/riders')
  @RequirePermission({ resource: 'transport', action: 'view' })
  riders(@Param('routeId', ParseUUIDPipe) routeId: string, @Query() q: TransportRidersQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    const { schoolId, ...filters } = q;
    return this.transport.riders(schoolId, routeId, contextOf(t, req), filters);
  }

  @Get('assignments/:studentId')
  @RequirePermission({ resource: 'transport', action: 'view' })
  async assignment(@Param('studentId', ParseUUIDPipe) studentId: string, @Query() q: TransportSchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return { assignment: await this.transport.assignment(q.schoolId, studentId, contextOf(t, req)) };
  }

  @Put('assignments/:studentId')
  @RequirePermission({ resource: 'transport', action: 'edit' })
  assign(@Param('studentId', ParseUUIDPipe) studentId: string, @Body() dto: AssignTransportDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.transport.assign(studentId, dto, contextOf(t, req));
  }

  @Delete('assignments/:studentId')
  @HttpCode(204)
  @RequirePermission({ resource: 'transport', action: 'edit' })
  unassign(@Param('studentId', ParseUUIDPipe) studentId: string, @Query() q: TransportSchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.transport.unassign(q.schoolId, studentId, contextOf(t, req));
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
