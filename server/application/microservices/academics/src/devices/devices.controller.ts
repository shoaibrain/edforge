import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import type { RequestContext } from '../common/entities';
import { DevicesService } from './devices.service';
import { DeviceEventsService } from './device-events.service';
import { CreateDeviceDto, CredentialQueryDto, DeviceEventBatchDto, DeviceSchoolQueryDto, PunchQueryDto, RemoveCredentialQueryDto, RotateDeviceKeyDto, SetCredentialDto, UpdateDeviceDto } from './devices.dto';

/** #1934 follow-up — attendance devices, the cards they read and the reads they send, behind `acadDevices`. */
@Controller('academics/devices')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DevicesController {
  constructor(private readonly devices: DevicesService, private readonly events: DeviceEventsService) {}

  @Get()
  @RequirePermission({ resource: 'students', action: 'manage' })
  list(@Query() q: DeviceSchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.devices.list(q.schoolId, contextOf(t, req));
  }

  @Post()
  @RequirePermission({ resource: 'students', action: 'manage' })
  create(@Body() dto: CreateDeviceDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.devices.create(dto, contextOf(t, req));
  }

  @Get('credentials')
  @RequirePermission({ resource: 'students', action: 'edit' })
  credentials(@Query() q: CredentialQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.devices.credentialsOf(q.schoolId, q.personType, q.personId, contextOf(t, req));
  }

  @Put('credentials')
  @RequirePermission({ resource: 'students', action: 'edit' })
  setCredential(@Body() dto: SetCredentialDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.devices.setCredential(dto, contextOf(t, req));
  }

  @Delete('credentials')
  @HttpCode(204)
  @RequirePermission({ resource: 'students', action: 'edit' })
  removeCredential(@Query() q: RemoveCredentialQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.devices.removeCredential(q.schoolId, q.kind, q.value, contextOf(t, req));
  }

  /** A school day's device log (first arrival, last exit) for students in scope, or for staff. */
  @Get('punches')
  @RequirePermission({ resource: 'attendance', action: 'view' })
  punches(@Query() q: PunchQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.devices.punches(q.schoolId, q.date, q.personType, contextOf(t, req));
  }

  /**
   * A bridge relays a device's reads with the device's key; the caller must
   * be allowed to take attendance. One result per read, in order.
   */
  @Post('events')
  @HttpCode(200)
  @RequirePermission({ resource: 'attendance', action: 'create' })
  recordEvents(@Body() dto: DeviceEventBatchDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.events.record(dto, contextOf(t, req));
  }

  @Patch(':deviceId')
  @RequirePermission({ resource: 'students', action: 'manage' })
  update(@Param('deviceId', ParseUUIDPipe) deviceId: string, @Body() dto: UpdateDeviceDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.devices.update(deviceId, dto, contextOf(t, req));
  }

  @Post(':deviceId/key')
  @HttpCode(200)
  @RequirePermission({ resource: 'students', action: 'manage' })
  rotateKey(@Param('deviceId', ParseUUIDPipe) deviceId: string, @Body() dto: RotateDeviceKeyDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.devices.rotateKey(deviceId, dto.schoolId, dto.version, contextOf(t, req));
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
