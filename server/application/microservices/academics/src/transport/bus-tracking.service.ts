import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { parseStudentCardCode } from '@aibrains/shared-types';
import { academicFlagOn, decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import type { StudentDocumentEntity } from '../students/student-documents.service';
import { TransportKeys, failedAt } from './transport-rules';
import type { TransportAssignment, TransportRider, TransportRoute, TransportVehicle } from './transport.service';
import { BusKeys, fixStale, newestUsableFix, rideExpiry, scanTimeUsable, tripExpiry, tripOver } from './bus-tracking-rules';
import { BusAlertsService } from './bus-alerts.service';
import { notRidingForStudent } from './plan-changes.service';
import { BUS_LOCATION_CONSENT_VERSION, type BoardingScanResultDto, type BoardingScansDto, type GrantBusConsentDto, type LocationFix, type MyTripDto, type NotRidingEntryDto, type StartTripDto, type TripLocationsDto } from '@aibrains/shared-types';

type Crew = 'driver' | 'aide';

const PHOTO_READS_AT_ONCE = 10;

export interface BusConsent {
  tenantId: string;
  entityKey: string;
  entityType: 'TRANSPORT_LOC_CONSENT';
  schoolId: string;
  staffId: string;
  userId: string;
  consentVersion: string;
  status: 'granted' | 'withdrawn';
  grantedAt?: string;
  withdrawnAt?: string;
  updatedAt: string;
}

export interface LiveTrip {
  tenantId: string;
  entityKey: string;
  entityType: 'TRANSPORT_LIVE';
  schoolId: string;
  routeId: string;
  tripId: string;
  direction: 'to_school' | 'from_school';
  driverStaffId: string;
  driverUserId: string;
  vehicleId?: string;
  startedAt: string;
  latitude?: number;
  longitude?: number;
  accuracyM?: number;
  headingDeg?: number;
  speedKmh?: number;
  recordedAt?: string;
  /** Stops whose near-stop alert this trip has sent. */
  alertedStops?: Set<string>;
  ttl: number;
}

export interface TripView {
  routeId: string;
  tripId: string;
  direction: LiveTrip['direction'];
  startedAt: string;
  vehicleId?: string;
  position?: { latitude: number; longitude: number; accuracyM?: number; headingDeg?: number; speedKmh?: number; recordedAt: string };
  stale: boolean;
}

export interface Ride {
  tenantId: string;
  entityKey: string;
  entityType: 'TRANSPORT_RIDE';
  schoolId: string;
  routeId: string;
  tripId: string;
  studentId: string;
  direction: LiveTrip['direction'];
  boardedAt?: string;
  droppedAt?: string;
  ttl: number;
}

export type BoardingScanResult = BoardingScanResultDto;

export interface StudentBusView {
  studentId: string;
  routeId: string;
  routeName: string;
  pickupStopId: string;
  dropStopId: string;
  stops: TransportRoute['stops'];
  trip: TripView | null;
  /** On the running trip: when the child got on and off, from the driver's card scans. */
  ride: { boardedAt?: string; droppedAt?: string } | null;
  /** #2432, with `acadTransportPlanChanges` on: the trips from today on the child is not riding. */
  notRiding?: NotRidingEntryDto[];
}

/**
 * #1935 (C4.8) — the live position of a school bus, shared by its driver's
 * phone with the driver's own consent. The privacy rules are in
 * bus-tracking-rules.ts. Behind `acadBusTracking` (and `acadTransport`).
 * A location write costs one conditional update and keeps no history.
 */
@Injectable()
export class BusTrackingService {
  private readonly logger = new Logger(BusTrackingService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly identityClient: IdentityClientService,
    private readonly alerts: BusAlertsService,
  ) {}

  // ── the driver's consent ────────────────────────────────────────────────

  async consent(schoolId: string, context: RequestContext): Promise<{ consentVersion: string; consent: BusConsent | null }> {
    const client = await this.open(context);
    const staffId = await this.ownStaffId(schoolId, context);
    const row = await this.dynamoDb.getItem<BusConsent>(client, context.tenantId, BusKeys.consent(schoolId, staffId), true);
    return { consentVersion: BUS_LOCATION_CONSENT_VERSION, consent: row };
  }

  async grantConsent(body: GrantBusConsentDto, context: RequestContext): Promise<BusConsent> {
    const client = await this.open(context);
    const staffId = await this.ownStaffId(body.schoolId, context);
    const now = new Date().toISOString();
    const row: BusConsent = {
      tenantId: context.tenantId, entityKey: BusKeys.consent(body.schoolId, staffId), entityType: 'TRANSPORT_LOC_CONSENT',
      schoolId: body.schoolId, staffId, userId: context.userId, consentVersion: body.consentVersion, status: 'granted', grantedAt: now, updatedAt: now,
    };
    await this.audit.commit(client, context, [{ Put: { TableName: this.table(), Item: row } }], [{
      schoolId: body.schoolId, action: 'TRANSPORT_LOCATION_CONSENT_GRANTED', target: { type: 'transport_location_consent', id: staffId }, after: { consentVersion: body.consentVersion },
    }]);
    return row;
  }

  /** Withdrawing ends every trip this driver is on at the school and deletes its position in the same write. */
  async withdrawConsent(schoolId: string, context: RequestContext): Promise<BusConsent> {
    const client = await this.open(context);
    const staffId = await this.ownStaffId(schoolId, context);
    const current = await this.dynamoDb.getItem<BusConsent>(client, context.tenantId, BusKeys.consent(schoolId, staffId), true);
    if (!current || current.status !== 'granted') {
      throw new NotFoundException({ code: 'TRANSPORT_CONSENT_NOT_GIVEN', message: 'You have not agreed to share your location', meta: {} });
    }
    const now = new Date().toISOString();
    const row: BusConsent = { ...current, status: 'withdrawn', withdrawnAt: now, updatedAt: now };
    const trips = (await this.liveTrips(client, schoolId, context)).filter((t) => t.driverStaffId === staffId);
    await this.audit.commit(client, context, [
      { Put: { TableName: this.table(), Item: row } },
      ...trips.map((t) => ({ Delete: { TableName: this.table(), Key: this.key(context, t.entityKey) } })),
    ], [{
      schoolId, action: 'TRANSPORT_LOCATION_CONSENT_WITHDRAWN', target: { type: 'transport_location_consent', id: staffId },
      before: { consentVersion: current.consentVersion }, after: { tripsEnded: trips.map((t) => t.tripId) },
    }]);
    return row;
  }

  // ── trips ───────────────────────────────────────────────────────────────

  /**
   * The route's driver starts a trip. Only the route's driver (or, when the
   * route names none, its vehicle's driver) with consent given may start one;
   * a trip still running on the route is refused unless it is past its length.
   */
  async startTrip(routeId: string, body: StartTripDto, context: RequestContext): Promise<TripView> {
    const { schoolId } = body;
    const client = await this.open(context);
    const staffId = await this.ownStaffId(schoolId, context);
    const route = await this.dynamoDb.getItem<TransportRoute>(client, context.tenantId, TransportKeys.route(schoolId, routeId), true);
    if (!route || !route.isActive) throw new NotFoundException({ code: 'TRANSPORT_ROUTE_NOT_FOUND', message: 'No such route at this school', meta: { routeId } });
    const vehicle = route.vehicleId
      ? await this.dynamoDb.getItem<TransportVehicle>(client, context.tenantId, TransportKeys.vehicle(schoolId, route.vehicleId), true)
      : null;
    const driver = route.driverStaffId ?? vehicle?.driverStaffId;
    if (driver !== staffId) {
      throw new ForbiddenException({ code: 'TRANSPORT_NOT_ROUTE_DRIVER', message: 'Only the driver of this route can share its location', meta: { routeId } });
    }
    const consent = await this.dynamoDb.getItem<BusConsent>(client, context.tenantId, BusKeys.consent(schoolId, staffId), true);
    if (consent?.status !== 'granted' || consent.consentVersion !== BUS_LOCATION_CONSENT_VERSION) {
      throw new ConflictException({ code: 'TRANSPORT_CONSENT_NEEDED', message: 'Agree to share your location before starting a trip', meta: { consentVersion: BUS_LOCATION_CONSENT_VERSION } });
    }
    const startedAt = new Date().toISOString();
    const trip: LiveTrip = {
      tenantId: context.tenantId, entityKey: BusKeys.live(schoolId, routeId), entityType: 'TRANSPORT_LIVE', schoolId, routeId,
      tripId: randomUUID(), direction: body.direction, driverStaffId: staffId, driverUserId: context.userId,
      ...(route.vehicleId && { vehicleId: route.vehicleId }), startedAt, ttl: tripExpiry(startedAt),
    };
    // A trip still running under someone who is no longer the route's driver is handed over:
    // the route's current driver replaces it, and the old phone's fixes stop matching.
    const running = await this.dynamoDb.getItem<LiveTrip>(client, context.tenantId, trip.entityKey, true);
    const handover = running && !tripOver(running.startedAt, new Date(startedAt)) && running.driverStaffId !== staffId ? running : null;
    try {
      await this.audit.commit(client, context, [{ Put: handover
        ? {
          TableName: this.table(), Item: trip,
          ConditionExpression: 'tripId = :old',
          ExpressionAttributeValues: { ':old': handover.tripId },
        }
        : {
          TableName: this.table(), Item: trip,
          ConditionExpression: 'attribute_not_exists(entityKey) OR #ttl <= :now',
          ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: { ':now': Math.floor(Date.now() / 1000) },
        } }], [handover
        ? { schoolId, action: 'TRANSPORT_TRIP_HANDED_OVER', target: { type: 'transport_route', id: routeId }, before: { tripId: handover.tripId, driverStaffId: handover.driverStaffId }, after: { tripId: trip.tripId, direction: trip.direction } }
        : { schoolId, action: 'TRANSPORT_TRIP_STARTED', target: { type: 'transport_route', id: routeId }, after: { tripId: trip.tripId, direction: trip.direction } }]);
    } catch (error) {
      if (failedAt(error, 0)) throw new ConflictException({ code: 'TRANSPORT_TRIP_RUNNING', message: 'A trip is already running on this route; end it first', meta: { routeId } });
      throw error;
    }
    return view(trip, new Date());
  }

  /**
   * Keeps the newest usable fix of the batch, only on the trip this driver
   * started and only when newer than the fix held. No audit row per fix: the
   * position is not a record, and the write is the only cost of a ping.
   */
  async recordLocations(routeId: string, tripId: string, body: TripLocationsDto, context: RequestContext): Promise<{ kept: boolean }> {
    const { schoolId } = body;
    const client = await this.open(context);
    const trip = await this.dynamoDb.getItem<LiveTrip>(client, context.tenantId, BusKeys.live(schoolId, routeId), true);
    const now = new Date();
    if (!trip || trip.tripId !== tripId || tripOver(trip.startedAt, now)) throw tripEnded(routeId, tripId);
    if (trip.driverUserId !== context.userId) {
      throw new ForbiddenException({ code: 'TRANSPORT_NOT_TRIP_DRIVER', message: 'Only the driver who started this trip can send its location', meta: { tripId } });
    }
    const fix = newestUsableFix(body.fixes as LocationFix[], trip.startedAt, now);
    if (!fix) return { kept: false };
    const recordedAt = new Date(fix.recordedAt).toISOString();
    const values: Record<string, unknown> = { ':trip': tripId, ':me': context.userId, ':at': recordedAt, ':lat': fix.latitude, ':lng': fix.longitude };
    const sets = ['latitude = :lat', 'longitude = :lng', 'recordedAt = :at'];
    const removes: string[] = [];
    for (const field of ['accuracyM', 'headingDeg', 'speedKmh'] as const) {
      if (fix[field] === undefined) removes.push(field);
      else {
        sets.push(`${field} = :${field}`);
        values[`:${field}`] = fix[field];
      }
    }
    try {
      await client.send(new UpdateCommand({
        TableName: this.table(),
        Key: this.key(context, trip.entityKey),
        UpdateExpression: `SET ${sets.join(', ')}${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`,
        ConditionExpression: 'tripId = :trip AND driverUserId = :me AND (attribute_not_exists(recordedAt) OR recordedAt < :at)',
        ExpressionAttributeValues: values,
      }));
    } catch (error) {
      if ((error as { name?: string }).name === 'ConditionalCheckFailedException') return { kept: false };
      throw error;
    }
    await this.alerts.fixKept(client, context, trip, fix);
    return { kept: true };
  }

  /**
   * The trip's driver scans riders' ID cards as they get on and off (C4.7,
   * the gate's QR code). Only a rider of this route is recorded; the first
   * boarding and the last drop of the trip are kept, so a resent queue or a
   * double scan changes nothing. Each recorded time is audited, which is
   * what guardian alerts (C4.5) follow. No position and no roll-call mark.
   */
  async recordBoarding(routeId: string, tripId: string, body: BoardingScansDto, context: RequestContext): Promise<{ results: BoardingScanResult[] }> {
    const { schoolId } = body;
    const client = await this.open(context);
    const trip = await this.dynamoDb.getItem<LiveTrip>(client, context.tenantId, BusKeys.live(schoolId, routeId), true);
    const now = new Date();
    if (!trip || trip.tripId !== tripId || tripOver(trip.startedAt, now)) throw tripEnded(routeId, tripId);
    const aidesOn = await academicFlagOn('acadBusAides', context.tenantId);
    const crew = await this.crewOfTrip(client, trip, aidesOn, context);
    if (!crew) {
      throw new ForbiddenException({ code: 'TRANSPORT_NOT_TRIP_DRIVER', message: 'Only the driver who started this trip, or the bus aide, can record its riders', meta: { tripId } });
    }
    const riders = new Map<string, boolean>();
    const results: BoardingScanResult[] = [];
    for (const scan of body.scans) {
      const refused = (code: string, studentId?: string): BoardingScanResult => ({ mutationId: scan.mutationId, ...(studentId && { studentId }), result: 'refused', code });
      if (scan.studentId && !aidesOn) { results.push(refused('TRANSPORT_AIDES_DISABLED', scan.studentId)); continue; }
      const studentId = scan.studentId ?? (scan.code ? parseStudentCardCode(scan.code) : null);
      if (!studentId) { results.push(refused('TRANSPORT_SCAN_CODE_INVALID')); continue; }
      if (!scanTimeUsable(scan.at, trip.startedAt, now)) { results.push(refused('TRANSPORT_SCAN_TIME_OUTSIDE_TRIP', studentId)); continue; }
      if (!riders.has(studentId)) {
        riders.set(studentId, !!(await this.dynamoDb.getItem(client, context.tenantId, TransportKeys.rider(schoolId, routeId, studentId), true)));
      }
      if (!riders.get(studentId)) { results.push(refused('TRANSPORT_SCAN_NOT_ON_ROUTE', studentId)); continue; }
      results.push({ mutationId: scan.mutationId, studentId, result: await this.writeRide(client, trip, studentId, scan, crew, context) });
    }
    return { results };
  }

  private async writeRide(
    client: DynamoDBDocumentClient, trip: LiveTrip, studentId: string,
    scan: BoardingScansDto['scans'][number], crew: Crew, context: RequestContext,
  ): Promise<'recorded' | 'kept'> {
    const at = new Date(scan.at).toISOString();
    const field = scan.event === 'boarded' ? 'boardedAt' : 'droppedAt';
    // The first boarding and the last drop win, whatever order a queue arrives in.
    const keeps = scan.event === 'boarded' ? '#f > :at' : '#f < :at';
    try {
      const outcome = await this.audit.commit(client, context, [{ Update: {
        TableName: this.table(),
        Key: this.key(context, BusKeys.ride(trip.schoolId, trip.tripId, studentId)),
        UpdateExpression: 'SET #f = :at, entityType = :type, schoolId = :school, routeId = :route, tripId = :trip, studentId = :student, direction = :dir, #ttl = :ttl',
        ConditionExpression: `attribute_not_exists(#f) OR ${keeps}`,
        ExpressionAttributeNames: { '#f': field, '#ttl': 'ttl' },
        ExpressionAttributeValues: {
          ':at': at, ':type': 'TRANSPORT_RIDE', ':school': trip.schoolId, ':route': trip.routeId, ':trip': trip.tripId,
          ':student': studentId, ':dir': trip.direction, ':ttl': rideExpiry(trip.startedAt),
        },
      } }], [{
        schoolId: trip.schoolId, mutationId: scan.mutationId,
        action: scan.event === 'boarded' ? 'TRANSPORT_STUDENT_BOARDED' : 'TRANSPORT_STUDENT_DROPPED',
        target: { type: 'student', id: studentId },
        after: { routeId: trip.routeId, tripId: trip.tripId, direction: trip.direction, at, by: crew, via: scan.studentId ? 'tap' : 'card' },
        ttl: rideExpiry(trip.startedAt),
      }]);
      if (outcome !== 'committed') return 'kept';
    } catch (error) {
      if (failedAt(error, 0)) return 'kept';
      throw error;
    }
    await this.alerts.rideRecorded(client, context, trip, studentId, scan.event, at);
    return 'recorded';
  }

  /** The driver ends the trip, or a transport manager ends a trip left running; the position is deleted. */
  async endTrip(schoolId: string, routeId: string, tripId: string, context: RequestContext): Promise<void> {
    const client = await this.open(context);
    const trip = await this.dynamoDb.getItem<LiveTrip>(client, context.tenantId, BusKeys.live(schoolId, routeId), true);
    if (!trip || trip.tripId !== tripId) throw tripEnded(routeId, tripId);
    if (trip.driverUserId !== context.userId && !(await this.identityClient.checkPermission(context.userId, 'transport', 'manage', schoolId, context)).allowed) {
      throw new ForbiddenException({ code: 'TRANSPORT_NOT_TRIP_DRIVER', message: 'Only the driver who started this trip, or the transport office, can end it', meta: { tripId } });
    }
    try {
      await this.audit.commit(client, context, [{ Delete: {
        TableName: this.table(), Key: this.key(context, trip.entityKey),
        ConditionExpression: 'tripId = :trip', ExpressionAttributeValues: { ':trip': tripId },
      } }], [{ schoolId, action: 'TRANSPORT_TRIP_ENDED', target: { type: 'transport_route', id: routeId }, after: { tripId, endedBy: trip.driverUserId === context.userId ? 'driver' : 'office' } }]);
    } catch (error) {
      if (failedAt(error, 0)) throw tripEnded(routeId, tripId);
      throw error;
    }
  }

  // ── reading ─────────────────────────────────────────────────────────────

  /** Every bus on a trip at the school, for staff who see the whole school. */
  async liveForSchool(schoolId: string, context: RequestContext): Promise<{ items: TripView[] }> {
    const client = await this.open(context);
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type !== 'school') {
      throw new ForbiddenException({ code: 'TRANSPORT_LIVE_SCHOOL_ONLY', message: 'Only school-wide staff see every bus; guardians see their child\'s bus', meta: {} });
    }
    const now = new Date();
    return { items: (await this.liveTrips(client, schoolId, context)).filter((t) => !tripOver(t.startedAt, now)).map((t) => view(t, now)) };
  }

  /**
   * The bus of one student's route: its stops, the student's stops, and the
   * trip with its latest position while one is running. A guardian reaches
   * only their own children, a teacher only their own students.
   */
  async forStudent(schoolId: string, studentId: string, context: RequestContext): Promise<StudentBusView | null> {
    const client = await this.open(context);
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!(await this.dataScope.checkStudentInScope(scope, studentId, context))) {
      throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'No such student at this school', meta: { studentId } });
    }
    if (scope.type === 'student' && (await this.isRestrictedGuardian(client, studentId, context))) return null;
    const assignment = await this.dynamoDb.getItem<TransportAssignment>(client, context.tenantId, TransportKeys.assignment(schoolId, studentId), true);
    if (!assignment) return null;
    const [route, trip] = await Promise.all([
      this.dynamoDb.getItem<TransportRoute>(client, context.tenantId, TransportKeys.route(schoolId, assignment.routeId), true),
      this.dynamoDb.getItem<LiveTrip>(client, context.tenantId, BusKeys.live(schoolId, assignment.routeId), true),
    ]);
    if (!route) return null;
    const now = new Date();
    const running = trip && !tripOver(trip.startedAt, now) ? trip : null;
    const ride = running
      ? await this.dynamoDb.getItem<Ride>(client, context.tenantId, BusKeys.ride(schoolId, running.tripId, studentId), true)
      : null;
    const notRiding = await this.notRiding(client, schoolId, studentId, context);
    return {
      studentId, routeId: route.routeId, routeName: route.name,
      pickupStopId: assignment.pickupStopId, dropStopId: assignment.dropStopId, stops: route.stops,
      // Classroom scope (teachers) gets the route but not the live position; see bus-tracking-rules.
      trip: scope.type !== 'section' && running ? view(running, now) : null,
      ride: ride ? { ...(ride.boardedAt && { boardedAt: ride.boardedAt }), ...(ride.droppedAt && { droppedAt: ride.droppedAt }) } : null,
      ...(notRiding && { notRiding }),
    };
  }

  /**
   * #2403 — the routes the caller works as crew: the driver (the route's, or
   * its vehicle's when the route names none) or the bus aide (likewise). Only
   * what boarding needs: stops, riders' names and stops, the running trip and
   * its rides. No family contacts, no fees, no other bus.
   */
  async myTrips(schoolId: string, context: RequestContext): Promise<{ items: MyTripDto[] }> {
    const client = await this.open(context);
    if (!(await academicFlagOn('acadBusAides', context.tenantId))) {
      throw new NotFoundException({ code: 'TRANSPORT_AIDES_DISABLED', message: 'Bus aides are not turned on for this school', meta: { flag: 'acadBusAides' } });
    }
    const staffId = await this.ownStaffId(schoolId, context);
    const [routes, vehicles] = await Promise.all([
      this.every<TransportRoute>(client, TransportKeys.routePrefix(schoolId), context),
      this.every<TransportVehicle>(client, TransportKeys.vehiclePrefix(schoolId), context),
    ]);
    const byId = new Map(vehicles.map((v) => [v.vehicleId, v]));
    const mine = routes.filter((r) => r.isActive).flatMap((route) => {
      const vehicle = route.vehicleId ? byId.get(route.vehicleId) ?? null : null;
      const crewRole = crewRoleOf(route, vehicle, staffId);
      return crewRole ? [{ route, vehicle, crewRole }] : [];
    }).sort((a, b) => a.route.name.localeCompare(b.route.name));
    const now = new Date();
    const loaded = await Promise.all(mine.map(async ({ route, vehicle, crewRole }) => {
      const [riders, live] = await Promise.all([
        this.every<TransportRider>(client, TransportKeys.riderPrefix(schoolId, route.routeId), context),
        this.dynamoDb.getItem<LiveTrip>(client, context.tenantId, BusKeys.live(schoolId, route.routeId), true),
      ]);
      const running = live && !tripOver(live.startedAt, now) ? live : null;
      const rides = running ? await this.every<Ride>(client, BusKeys.ridePrefix(schoolId, running.tripId), context) : [];
      return { route, vehicle, crewRole, riders, running, rides };
    }));
    const riderIds = [...new Set(loaded.flatMap((l) => l.riders.map((r) => r.studentId)))];
    const [students, photos] = await Promise.all([this.students(client, riderIds, context), this.photoVersions(client, schoolId, riderIds, context)]);
    return {
      items: loaded.map(({ route, vehicle, crewRole, riders, running, rides }) => {
        const order = new Map(route.stops.map((s, i) => [s.stopId, i]));
        return {
          routeId: route.routeId, routeName: route.name,
          vehicle: vehicle ? { vehicleId: vehicle.vehicleId, label: vehicle.label } : null,
          crewRole, stops: route.stops,
          riders: [...riders]
            .sort((a, b) => (order.get(a.pickupStopId) ?? 999) - (order.get(b.pickupStopId) ?? 999) || a.studentId.localeCompare(b.studentId))
            .map((r) => {
              const student = students.get(r.studentId);
              const photoVersion = photos.get(r.studentId);
              return {
                studentId: r.studentId,
                name: student ? (crewRole === 'aide' ? student.firstName.trim() : fullName(student)) : '',
                ...(student?.currentGradeLevel && { gradeLevel: student.currentGradeLevel }),
                ...(photoVersion && { photoVersion }),
                pickupStopId: r.pickupStopId, dropStopId: r.dropStopId,
              };
            }),
          trip: running ? view(running, now) : null,
          rides: rides.map((r) => ({
            tripId: r.tripId, direction: r.direction, studentId: r.studentId,
            ...(r.boardedAt && { boardedAt: r.boardedAt }), ...(r.droppedAt && { droppedAt: r.droppedAt }),
          })),
        };
      }),
    };
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  /** Left out while the switch is off, or when the school's day cannot be told. */
  private async notRiding(client: DynamoDBDocumentClient, schoolId: string, studentId: string, context: RequestContext): Promise<NotRidingEntryDto[] | null> {
    if (!(await academicFlagOn('acadTransportPlanChanges', context.tenantId))) return null;
    const timeZone = await this.identityClient.getTenantTimezone(context).catch(() => null);
    if (!timeZone) return null;
    return notRidingForStudent(this.dynamoDb, client, context.tenantId, schoolId, studentId, localIsoDate(timeZone));
  }

  /** Who the caller is on this trip: the driver who started it, the route's current aide (under `acadBusAides`), or nobody. */
  private async crewOfTrip(client: DynamoDBDocumentClient, trip: LiveTrip, aidesOn: boolean, context: RequestContext): Promise<Crew | null> {
    if (trip.driverUserId === context.userId) return 'driver';
    if (!aidesOn) return null;
    const route = await this.dynamoDb.getItem<TransportRoute>(client, context.tenantId, TransportKeys.route(trip.schoolId, trip.routeId), true);
    if (!route) return null;
    const vehicle = route.vehicleId && !route.aideStaffId
      ? await this.dynamoDb.getItem<TransportVehicle>(client, context.tenantId, TransportKeys.vehicle(trip.schoolId, route.vehicleId), true)
      : null;
    const aide = route.aideStaffId ?? vehicle?.aideStaffId;
    if (!aide) return null;
    const staffId = await this.ownStaffId(trip.schoolId, context).catch(() => null);
    return staffId === aide ? 'aide' : null;
  }

  private async students(client: DynamoDBDocumentClient, ids: string[], context: RequestContext): Promise<Map<string, Student>> {
    if (!ids.length) return new Map();
    const students = await this.dynamoDb.batchGetItems<Student>(client, ids.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(id) })));
    return new Map(students.map((s) => [s.studentId, s]));
  }

  /** Each rider's current photo version, chosen as the photo route chooses it; a failed read leaves the rider on initials. */
  private async photoVersions(client: DynamoDBDocumentClient, schoolId: string, ids: string[], context: RequestContext): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (let i = 0; i < ids.length; i += PHOTO_READS_AT_ONCE) {
      await Promise.all(ids.slice(i, i + PHOTO_READS_AT_ONCE).map(async (studentId) => {
        try {
          const rows = await queryEveryPage<StudentDocumentEntity>(async (startKey, limit) => {
            const page = await this.dynamoDb.query<StudentDocumentEntity>(
              client, context.tenantId, EntityKeyBuilder.studentDocumentPrefix(studentId), 'documentType = :photo', { ':photo': 'photo' }, undefined, limit, startKey,
            );
            return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
          });
          const photo = rows
            .filter((d) => d.isActive !== false && d.documentType === 'photo' && d.status === 'ready' && d.schoolId === schoolId)
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
          if (photo) out.set(studentId, photo.documentId);
        } catch {
          this.logger.warn({ action: 'transport.my_trips_photo_unavailable', schoolId });
        }
      }));
    }
    return out;
  }

  private every<T>(client: DynamoDBDocumentClient, prefix: string, context: RequestContext): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<T>(client, context.tenantId, prefix, undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    }, 200);
  }

  private async open(context: RequestContext): Promise<DynamoDBDocumentClient> {
    const [transport, tracking] = await Promise.all([academicFlagOn('acadTransport', context.tenantId), academicFlagOn('acadBusTracking', context.tenantId)]);
    if (!transport || !tracking) {
      throw new NotFoundException({ code: 'BUS_TRACKING_DISABLED', message: 'Live bus location is not turned on for this school', meta: { flag: 'acadBusTracking' } });
    }
    return this.dynamoDb.getClient(context.tenantId, context.jwtToken);
  }

  /**
   * A guardian the school marked `contactRestricted` gets nothing of the
   * child's bus: no position, no ride times, and not the route and stops
   * either, since the pickup stop shows where the child is every day. They get
   * no alerts either. A student row that cannot be read counts as restricted
   * (fail closed). Anyone else on student scope (the student, other guardians)
   * is unaffected.
   */
  private async isRestrictedGuardian(client: DynamoDBDocumentClient, studentId: string, context: RequestContext): Promise<boolean> {
    const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    return !student || !!student.guardians?.some((g) => g.userId === context.userId && g.contactRestricted);
  }

  /** The caller's own staff record at the school: consent and trips belong to a person, never to whoever asks. */
  private async ownStaffId(schoolId: string, context: RequestContext): Promise<string> {
    const httpContext = { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role };
    const held = await this.identityClient.getUserRole(context.userId, schoolId, httpContext as never, context.email, context.emailVerified);
    const staffId = held?.staffId ?? (await this.identityClient.getOwnStaffId(context.userId, context)).staffId;
    if (!held || !staffId) {
      throw new ForbiddenException({ code: 'TRANSPORT_NOT_STAFF', message: 'Only a staff member of this school can share a bus location', meta: {} });
    }
    return staffId;
  }

  private liveTrips(client: DynamoDBDocumentClient, schoolId: string, context: RequestContext): Promise<LiveTrip[]> {
    return queryEveryPage<LiveTrip>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<LiveTrip>(client, context.tenantId, BusKeys.livePrefix(schoolId), undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    }, 200);
  }

  private key(context: RequestContext, entityKey: string) {
    return { tenantId: context.tenantId, entityKey };
  }

  private table(): string {
    return this.dynamoDb.getTableName();
  }
}

function tripEnded(routeId: string, tripId: string): ConflictException {
  return new ConflictException({ code: 'TRANSPORT_TRIP_ENDED', message: 'This trip has ended; stop sending its location', meta: { routeId, tripId } });
}

function view(t: LiveTrip, now: Date): TripView {
  return {
    routeId: t.routeId, tripId: t.tripId, direction: t.direction, startedAt: t.startedAt,
    ...(t.vehicleId && { vehicleId: t.vehicleId }),
    ...(t.recordedAt && t.latitude !== undefined && t.longitude !== undefined && {
      position: {
        latitude: t.latitude, longitude: t.longitude, recordedAt: t.recordedAt,
        ...(t.accuracyM !== undefined && { accuracyM: t.accuracyM }),
        ...(t.headingDeg !== undefined && { headingDeg: t.headingDeg }),
        ...(t.speedKmh !== undefined && { speedKmh: t.speedKmh }),
      },
    }),
    stale: fixStale(t.recordedAt, now),
  };
}

function crewRoleOf(route: TransportRoute, vehicle: TransportVehicle | null, staffId: string): Crew | null {
  if ((route.driverStaffId ?? vehicle?.driverStaffId) === staffId) return 'driver';
  if ((route.aideStaffId ?? vehicle?.aideStaffId) === staffId) return 'aide';
  return null;
}

function fullName(s: Pick<Student, 'firstName' | 'middleName' | 'lastName'>): string {
  return [s.firstName, s.middleName, s.lastName].map((p) => p?.trim()).filter(Boolean).join(' ');
}
