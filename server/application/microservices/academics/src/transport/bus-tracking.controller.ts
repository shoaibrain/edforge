import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { RequirePermission, TenantContext, TenantCredentials } from '@app/auth';
import { PermissionGuard } from '../common/guards/permission.guard';
import { AlsoPermit } from '../common/decorators/also-permit.decorator';
import type { RequestContext } from '../common/entities';
import { BusTrackingService } from './bus-tracking.service';
import { ZodValidationPipe } from 'nestjs-zod';
import { tripEventSchema, type TripEventDto } from '@aibrains/shared-types';
import { BoardingScansDto, BusSchoolQueryDto, ClearStandInQueryDto, GrantBusConsentDto, StandInDto, StartTripDto, StopTimesQueryDto, TransportSettingsDto, TripLocationsDto, TripStopEventsDto, EmptyCheckDto, TripChecksQueryDto, UpdateTransportRulesDtoZ, PaperOverrideDto } from './bus-tracking.dto';
import { TransportRulesService } from './transport-rules.service';

/**
 * #1935 (C4.8) — live bus location from the driver's phone, behind
 * `acadBusTracking`. Driver routes need `transport:view` or `transport-crew`
 * and then the route's own driver; the student route needs `students:view` and
 * then the student in the caller's scope (a guardian's own child). A driver or
 * aide on the crew role (#2403) holds only `transport-crew`: `view` for reads,
 * `enter` for writes, each bound by the service to the caller's own bus.
 */
@Controller('academics/transport')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class BusTrackingController {
  constructor(private readonly bus: BusTrackingService, private readonly schoolRules: TransportRulesService) {}

  @Get('location-consent')
  @RequirePermission({ resource: 'transport', action: 'view' })
  @AlsoPermit({ resource: 'transport-crew', action: 'view' })
  consent(@Query() q: BusSchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.consent(q.schoolId, contextOf(t, req));
  }

  @Put('location-consent')
  @RequirePermission({ resource: 'transport', action: 'view' })
  @AlsoPermit({ resource: 'transport-crew', action: 'enter' })
  grantConsent(@Body() dto: GrantBusConsentDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.grantConsent(dto, contextOf(t, req));
  }

  @Delete('location-consent')
  @RequirePermission({ resource: 'transport', action: 'view' })
  @AlsoPermit({ resource: 'transport-crew', action: 'enter' })
  withdrawConsent(@Query() q: BusSchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.withdrawConsent(q.schoolId, contextOf(t, req));
  }

  @Post('routes/:routeId/trips')
  @RequirePermission({ resource: 'transport', action: 'view' })
  @AlsoPermit({ resource: 'transport-crew', action: 'enter' })
  startTrip(@Param('routeId', ParseUUIDPipe) routeId: string, @Body() dto: StartTripDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.startTrip(routeId, dto, contextOf(t, req));
  }

  @Post('routes/:routeId/trips/:tripId/locations')
  @HttpCode(200)
  @RequirePermission({ resource: 'transport', action: 'view' })
  @AlsoPermit({ resource: 'transport-crew', action: 'enter' })
  recordLocations(@Param('routeId', ParseUUIDPipe) routeId: string, @Param('tripId', ParseUUIDPipe) tripId: string, @Body() dto: TripLocationsDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.recordLocations(routeId, tripId, dto, contextOf(t, req));
  }

  @Post('routes/:routeId/trips/:tripId/scans')
  @HttpCode(200)
  @RequirePermission({ resource: 'transport', action: 'view' })
  @AlsoPermit({ resource: 'transport-crew', action: 'enter' })
  recordBoarding(@Param('routeId', ParseUUIDPipe) routeId: string, @Param('tripId', ParseUUIDPipe) tripId: string, @Body() dto: BoardingScansDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.recordBoarding(routeId, tripId, dto, contextOf(t, req));
  }

  /** #2436 — the trip's driver says when the bus reached or left its stops (acadTransportStopTimes). */
  @Post('routes/:routeId/trips/:tripId/stops')
  @HttpCode(200)
  @RequirePermission({ resource: 'transport', action: 'view' })
  @AlsoPermit({ resource: 'transport-crew', action: 'enter' })
  recordStops(@Param('routeId', ParseUUIDPipe) routeId: string, @Param('tripId', ParseUUIDPipe) tripId: string, @Body() dto: TripStopEventsDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.recordStops(routeId, tripId, dto, contextOf(t, req));
  }

  @Get('routes/:routeId/stop-times')
  @RequirePermission({ resource: 'transport', action: 'view' })
  stopTimes(@Param('routeId', ParseUUIDPipe) routeId: string, @Query() q: StopTimesQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.stopTimes(routeId, q, contextOf(t, req));
  }

  /** #2436 — riders of a trip who got on and were never marked off, a trip the server closed included. */
  @Get('routes/:routeId/trips/:tripId/unaccounted')
  @RequirePermission({ resource: 'transport', action: 'view' })
  @AlsoPermit({ resource: 'transport-crew', action: 'view' })
  unaccounted(@Param('routeId', ParseUUIDPipe) routeId: string, @Param('tripId', ParseUUIDPipe) tripId: string, @Query() q: BusSchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.unaccounted(q.schoolId, routeId, tripId, contextOf(t, req));
  }

  @Post('routes/:routeId/trips/:tripId/events')
  @HttpCode(200)
  @RequirePermission({ resource: 'transport', action: 'view' })
  @AlsoPermit({ resource: 'transport-crew', action: 'enter' })
  recordEvent(@Param('routeId', ParseUUIDPipe) routeId: string, @Param('tripId', ParseUUIDPipe) tripId: string, @Body(new ZodValidationPipe(tripEventSchema)) dto: TripEventDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.recordEvent(routeId, tripId, dto, contextOf(t, req));
  }

  @Put('routes/:routeId/stand-in')
  @RequirePermission({ resource: 'transport', action: 'manage' })
  setStandIn(@Param('routeId', ParseUUIDPipe) routeId: string, @Body() dto: StandInDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.setStandIn(routeId, dto, contextOf(t, req));
  }

  @Delete('routes/:routeId/stand-in')
  @HttpCode(204)
  @RequirePermission({ resource: 'transport', action: 'manage' })
  clearStandIn(@Param('routeId', ParseUUIDPipe) routeId: string, @Query() q: ClearStandInQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.clearStandIn(routeId, q, contextOf(t, req));
  }

  @Get('settings')
  @RequirePermission({ resource: 'transport', action: 'view' })
  settings(@Query() q: BusSchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.settings(q.schoolId, contextOf(t, req));
  }

  /** The crew's end-of-trip check that no one is on board (acadTransportHandovers). */
  @Post('routes/:routeId/trips/:tripId/empty-check')
  @HttpCode(200)
  @RequirePermission({ resource: 'transport', action: 'view' })
  @AlsoPermit({ resource: 'transport-crew', action: 'enter' })
  emptyCheck(@Param('routeId', ParseUUIDPipe) routeId: string, @Param('tripId', ParseUUIDPipe) tripId: string, @Body() dto: EmptyCheckDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.emptyCheck(routeId, tripId, dto, contextOf(t, req));
  }

  @Get('trip-checks')
  @RequirePermission({ resource: 'transport', action: 'view' })
  tripChecks(@Query() q: TripChecksQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.tripChecks(q.schoolId, q.date, contextOf(t, req));
  }

  @Post('vehicles/:vehicleId/paper-override')
  @HttpCode(200)
  // edit, not manage: the school's leaders and the transport office can let a bus go.
  @RequirePermission({ resource: 'transport', action: 'edit' })
  overridePaper(@Param('vehicleId', ParseUUIDPipe) vehicleId: string, @Body() dto: PaperOverrideDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.overridePaper(vehicleId, dto, contextOf(t, req));
  }

  @Put('settings')
  @RequirePermission({ resource: 'transport', action: 'manage' })
  saveSettings(@Body() dto: TransportSettingsDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.saveSettings(dto, contextOf(t, req));
  }

  @Get('rules')
  @RequirePermission({ resource: 'transport', action: 'view' })
  rules(@Query() q: BusSchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.schoolRules.read(q.schoolId, contextOf(t, req));
  }

  @Patch('rules')
  @RequirePermission({ resource: 'transport', action: 'manage' })
  saveRules(@Body() dto: UpdateTransportRulesDtoZ, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.schoolRules.update(dto, contextOf(t, req));
  }

  @Delete('routes/:routeId/trips/:tripId')
  @HttpCode(204)
  @RequirePermission({ resource: 'transport', action: 'view' })
  @AlsoPermit({ resource: 'transport-crew', action: 'enter' })
  endTrip(@Param('routeId', ParseUUIDPipe) routeId: string, @Param('tripId', ParseUUIDPipe) tripId: string, @Query() q: BusSchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.endTrip(q.schoolId, routeId, tripId, contextOf(t, req));
  }

  /** #2403 — the caller's own bus as its driver or aide (acadBusAides). The crew role holds transport-crew; other drivers hold transport:view. */
  @Get('my-trips')
  @RequirePermission({ resource: 'transport-crew', action: 'view' })
  @AlsoPermit({ resource: 'transport', action: 'view' })
  myTrips(@Query() q: BusSchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.myTrips(q.schoolId, contextOf(t, req));
  }

  @Get('live')
  @RequirePermission({ resource: 'transport', action: 'view' })
  live(@Query() q: BusSchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return this.bus.liveForSchool(q.schoolId, contextOf(t, req));
  }

  @Get('students/:studentId/bus')
  @RequirePermission({ resource: 'students', action: 'view' })
  async forStudent(@Param('studentId', ParseUUIDPipe) studentId: string, @Query() q: BusSchoolQueryDto, @TenantCredentials() t: TenantContext, @Req() req: Request) {
    return { bus: await this.bus.forStudent(q.schoolId, studentId, contextOf(t, req)) };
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
