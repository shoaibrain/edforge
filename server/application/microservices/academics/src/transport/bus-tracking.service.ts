import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { QueryCommand, UpdateCommand, type DynamoDBDocumentClient, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { parseStudentCardCode } from '@aibrains/shared-types';
import { academicFlagOn, decodeKey, localIsoDate, queryEveryPage, asked } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import type { StudentDocumentEntity } from '../students/student-documents.service';
import { TransportKeys, failedAt } from './transport-rules';
import { gradeMayWalkHome, savedRules } from './transport-school-rules';
import type { TransportAssignment, TransportRider, TransportRoute, TransportVehicle } from './transport.service';
import {
  BusKeys, STOP_TIMES_TRIPS, closeByFor, expectedAt, finalStop, fixStale, haversineMetres, lateMinutes, learnStopTimes, newestUsableFix, rideExpiry, scanTimeUsable,
  stopsInTripOrder, tripDone, tripExpiry,
  type LearnedStopTime, type TripStopTimes,
} from './bus-tracking-rules';
import { recordDocumentPrefix, type RecordDocumentEntity } from '../record-documents/record-documents.service';
import { lapsedPapers, paperOverrideKey, paperOverridePrefix, type PaperOverride } from './vehicle-papers';
import { BusAlertsService } from './bus-alerts.service';
import { SchoolCalendarService } from '../common/services/school-calendar.service';
import { addDaysUTC } from '../common/school-calendar';
import { collectorNameReaders, notRidingForStudent, notRidingOnRoute, otherCollectorsForStudent, otherCollectorsOnRoute } from './plan-changes.service';
import { CollectorsService } from '../collectors/collectors.service';
import { riderSectionLetters } from './rider-sections';
import { TripEventKeys, firstNameOf, standInExpiry } from './trip-events-rules';
import { tripEventsOn } from './trip-events-gate';
import {
  BUS_LOCATION_CONSENT_VERSION, type BoardingScanResultDto, type BoardingScansDto, type ClearStandInDto, type GrantBusConsentDto, type LocationFix, type MyTripDto, type MyTripsResponseDto, type NotRidingEntryDto, type OtherCollectorEntryDto, type RouteStop, type StandInDto, type StartTripDto, type StopTimesQueryDto, type TransportSettingsDto, type TransportSettingsView, type TripEventDto, type TripLocationsDto, type EmptyCheckDto, type TripChecksResponseDto, type PaperOverrideDto, BUS_TRIP_DIRECTIONS,
  type TripStopEventsDto,
} from '@aibrains/shared-types';
import { userRecordBlocked } from '../common/record-access';

type Crew = 'driver' | 'aide';

const LEADER_ROLES = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);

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
  /** #2436: the trip is over at this time if nobody ends it; `ttl` follows it. */
  closeBy?: string;
  delayMinutes?: number;
  delayReason?: string;
  delayAt?: string;
  helpAt?: string;
  standIn?: { vehicleId: string; label: string; registrationNumber: string };
  /** Snapshotted at the start: first name and plate only, so a family never needs a staff read. */
  crew?: { driverFirstName?: string; aideFirstName?: string; plate?: string; busColour?: string; busLabel?: string };
  ttl: number;
  emptyCheckedAt?: string;
}

export interface TransportStandIn {
  tenantId: string;
  entityKey: string;
  entityType: 'TRANSPORT_STANDIN';
  schoolId: string;
  routeId: string;
  date: string;
  direction: LiveTrip['direction'];
  vehicleId: string;
  driverStaffId?: string;
  updatedAt: string;
  updatedBy: string;
  ttl: number;
}

/** How long the office may let a lapsed paper run while the renewal is uploaded. */
const PAPER_OVERRIDE_MAX_DAYS = 30;

export interface TransportSettings {
  tenantId: string;
  entityKey: string;
  entityType: 'TRANSPORT_SETTINGS';
  schoolId: string;
  transportPhone?: string;
  updatedAt: string;
  updatedBy: string;
}

export interface TripEventResult {
  result: 'recorded' | 'kept' | 'replayed';
  trip: TripView;
}

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

/** #2436: the stop events of one trip (TRANSPORT_STOP_TIMES row). */
export interface TripStopsRow extends TripStopTimes {
  tenantId: string;
  entityKey: string;
  entityType: 'TRANSPORT_STOP_TIMES';
  schoolId: string;
  routeId: string;
  direction: LiveTrip['direction'];
  /** Who ended the trip. 'server' is a close nobody made: it is never an empty-bus check. */
  endedBy?: TripEndedBy;
  endedAt?: string;
  ttl: number;
}

export type TripEndedBy = 'driver' | 'office' | 'server';

/** A rider who got on and was never marked off: still to be accounted for. */
export interface UnaccountedRider {
  studentId: string;
  boardedAt: string;
}

export interface TripStopEventResult {
  mutationId: string;
  stopId: string;
  result: 'recorded' | 'kept' | 'refused';
  code?: string;
}

export interface TripView {
  routeId: string;
  tripId: string;
  direction: LiveTrip['direction'];
  startedAt: string;
  vehicleId?: string;
  position?: { latitude: number; longitude: number; accuracyM?: number; headingDeg?: number; speedKmh?: number; recordedAt: string };
  stale: boolean;
  /** #2436, with acadTransportStopTimes on. */
  stops?: Array<{ stopId: string; reachedAt?: string; leftAt?: string; expectedAt: string | null }>;
  nextStopId?: string | null;
  lateMinutes?: number;
  distanceToNextM?: number;
  delay?: { minutes: number; reason?: string; at: string };
  help?: { at: string };
  standIn?: { vehicleId: string; label: string; registrationNumber: string } | null;
  helpPhone?: string;
  emptyCheckedAt?: string;
}

export interface Ride {
  /** Set while a boarding stands on the office's word alone. */
  officeBoarded?: boolean;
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
  notAtStopAt?: string;
  staysOnBusAt?: string;
  handedTo?: 'collector' | 'alone' | 'school';
  handedToCollectorId?: string;
  handedToName?: string;
  handedStopId?: string;
  /** Who drove the trip, so they can still see who is left once it has ended. */
  driverUserId?: string;
  ttl: number;
}

export type BoardingScanResult = BoardingScanResultDto;

type RideTimes = Pick<Ride, 'boardedAt' | 'droppedAt' | 'notAtStopAt' | 'staysOnBusAt'>;

function rideTimes(r: Ride): RideTimes {
  return {
    ...(r.boardedAt && { boardedAt: r.boardedAt }), ...(r.droppedAt && { droppedAt: r.droppedAt }),
    ...(r.notAtStopAt && { notAtStopAt: r.notAtStopAt }), ...(r.staysOnBusAt && { staysOnBusAt: r.staysOnBusAt }),
  };
}

type RideView = RideTimes & { handover?: { to: NonNullable<Ride['handedTo']>; name?: string; stopName?: string } };

function rideView(r: Ride, stops: readonly RouteStop[], names: boolean): RideView {
  const stopName = stops.find((s) => s.stopId === r.handedStopId)?.name;
  return {
    ...rideTimes(r),
    ...(r.handedTo && { handover: { to: r.handedTo, ...(names && r.handedToName && { name: r.handedToName }), ...(stopName && { stopName }) } }),
  };
}

export interface TripLog {
  tenantId: string;
  entityKey: string;
  entityType: 'TRANSPORT_TRIP_LOG';
  schoolId: string;
  routeId: string;
  tripId: string;
  direction: LiveTrip['direction'];
  date: string;
  startedAt: string;
  driverUserId: string;
  endedAt?: string;
  endedBy?: string;
  emptyCheckedAt?: string;
  checkedByUserId?: string;
  checkedByRole?: string;
  /** Set when the office recorded the check after the trip was over. */
  recordedLateAt?: string;
  ttl: number;
}

const SCAN_FIELD = { boarded: 'boardedAt', dropped: 'droppedAt', notAtStop: 'notAtStopAt', staysOnBus: 'staysOnBusAt' } as const;
const SCAN_ACTION = {
  boarded: 'TRANSPORT_STUDENT_BOARDED', dropped: 'TRANSPORT_STUDENT_DROPPED',
  notAtStop: 'TRANSPORT_STUDENT_NOT_AT_STOP', staysOnBus: 'TRANSPORT_STUDENT_STAYS_ON_BUS',
} as const;

export interface StudentBusView {
  studentId: string;
  routeId: string;
  routeName: string;
  pickupStopId: string;
  dropStopId: string;
  stops: TransportRoute['stops'];
  trip: TripView | null;
  /** On the running trip: when the child got on and off, from the driver's card scans. */
  ride: RideView | null;
  today?: ({ tripId: string; direction: string; endedAt?: string } & RideView)[];
  crew?: { driverFirstName?: string; aideFirstName?: string; plate?: string; busColour?: string; busLabel?: string } | null;
  /** The route's usual bus, whether or not a trip is running; null when the route has none. */
  bus: { label: string; busColour?: string; plate?: string } | null;
  /** #2432, with `acadTransportPlanChanges` on: the trips from today on the child is not riding. */
  notRiding?: NotRidingEntryDto[];
  otherCollector?: OtherCollectorEntryDto[];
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
    private readonly calendar: SchoolCalendarService,
    private readonly collectors: CollectorsService,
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
    const events = await academicFlagOn('acadTransportTripEvents', context.tenantId);
    const standIn = events
      ? await this.dynamoDb.getItem<TransportStandIn>(client, context.tenantId, TripEventKeys.standIn(schoolId, routeId, await this.schoolToday(context), body.direction), true)
      : null;
    const driver = standIn?.driverStaffId ?? route.driverStaffId ?? vehicle?.driverStaffId;
    if (driver !== staffId) {
      throw new ForbiddenException({ code: 'TRANSPORT_NOT_ROUTE_DRIVER', message: 'Only the driver of this route can share its location', meta: { routeId } });
    }
    const standInVehicle = standIn
      ? await this.dynamoDb.getItem<TransportVehicle>(client, context.tenantId, TransportKeys.vehicle(schoolId, standIn.vehicleId), true)
      : null;
    if (standIn) seatsFor(standInVehicle, route);
    const tripVehicle = standInVehicle ?? vehicle;
    if (tripVehicle && (await this.paperGateOn(context))) {
      await this.refuseLapsed(client, schoolId, tripVehicle.vehicleId, { routeId, direction: body.direction }, context);
    }
    const consent = await this.dynamoDb.getItem<BusConsent>(client, context.tenantId, BusKeys.consent(schoolId, staffId), true);
    if (consent?.status !== 'granted' || consent.consentVersion !== BUS_LOCATION_CONSENT_VERSION) {
      throw new ConflictException({ code: 'TRANSPORT_CONSENT_NEEDED', message: 'Agree to share your location before starting a trip', meta: { consentVersion: BUS_LOCATION_CONSENT_VERSION } });
    }
    if ((await savedRules(this.dynamoDb, client, context, schoolId)).busAideRequired && !(route.aideStaffId ?? vehicle?.aideStaffId)) {
      throw new ConflictException({ code: 'TRANSPORT_AIDE_REQUIRED', message: 'This school requires a bus aide, and none is assigned to this route', meta: { routeId } });
    }
    const startedAt = new Date().toISOString();
    const trip: LiveTrip = {
      tenantId: context.tenantId, entityKey: BusKeys.live(schoolId, routeId), entityType: 'TRANSPORT_LIVE', schoolId, routeId,
      tripId: randomUUID(), direction: body.direction, driverStaffId: staffId, driverUserId: context.userId,
      ...(route.vehicleId && { vehicleId: route.vehicleId }), startedAt, ttl: tripExpiry(startedAt),
    };
    if (events) {
      if (standInVehicle) {
        trip.vehicleId = standInVehicle.vehicleId;
        trip.standIn = { vehicleId: standInVehicle.vehicleId, label: standInVehicle.label, registrationNumber: standInVehicle.registrationNumber };
      }
      const driverFirstName = firstNameOf(await this.identityClient.getUserDisplayName(context.userId, context));
      const aideStaffId = (await academicFlagOn('acadBusAides', context.tenantId)) ? route.aideStaffId ?? vehicle?.aideStaffId : undefined;
      const aideFirstName = aideStaffId ? firstNameOf((await this.identityClient.staffNamesAtSchool(schoolId, [aideStaffId], context)).get(aideStaffId)) : undefined;
      trip.crew = {
        ...(driverFirstName && { driverFirstName }),
        ...(tripVehicle && { plate: tripVehicle.registrationNumber }),
        ...(tripVehicle?.busColour && { busColour: tripVehicle.busColour }),
        ...(tripVehicle?.label && { busLabel: tripVehicle.label }),
        ...(aideFirstName && { aideFirstName }),
      };
    }
    const log: TripLog | null = await academicFlagOn('acadTransportHandovers', context.tenantId) ? {
      tenantId: context.tenantId, entityKey: BusKeys.log(schoolId, await this.schoolToday(context), trip.tripId), entityType: 'TRANSPORT_TRIP_LOG',
      schoolId, routeId, tripId: trip.tripId, direction: trip.direction, date: await this.schoolToday(context), startedAt,
      driverUserId: context.userId, ttl: rideExpiry(startedAt),
    } : null;
    if (await this.stopTimesOn(context)) {
      trip.closeBy = closeByFor(startedAt, await this.learned(client, context, schoolId, routeId, body.direction));
      trip.ttl = Math.min(trip.ttl, closeTtl(trip.closeBy));
    }
    // A trip still running under someone who is no longer the route's driver is handed over:
    // the route's current driver replaces it, and the old phone's fixes stop matching.
    const running = await this.dynamoDb.getItem<LiveTrip>(client, context.tenantId, trip.entityKey, true);
    if (running) await this.closeIfDue(client, running, context, new Date(startedAt));
    const handover = running && !tripDone(running, new Date(startedAt)) && running.driverStaffId !== staffId ? running : null;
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
        } }, ...(log ? [{ Put: { TableName: this.table(), Item: log } }] : [])], [handover
        ? { schoolId, action: 'TRANSPORT_TRIP_HANDED_OVER', target: { type: 'transport_route', id: routeId }, before: { tripId: handover.tripId, driverStaffId: handover.driverStaffId }, after: { tripId: trip.tripId, direction: trip.direction } }
        : { schoolId, action: 'TRANSPORT_TRIP_STARTED', target: { type: 'transport_route', id: routeId }, after: { tripId: trip.tripId, direction: trip.direction, ...(trip.standIn && { standInVehicleId: trip.standIn.vehicleId }) } }]);
    } catch (error) {
      if (failedAt(error, 0)) throw new ConflictException({ code: 'TRANSPORT_TRIP_RUNNING', message: 'A trip is already running on this route; end it first', meta: { routeId } });
      throw error;
    }
    if (!events) return view(trip, new Date());
    const helpPhone = await this.helpPhone(client, schoolId, context);
    return { ...view(trip, new Date(), { events, help: true }), ...(helpPhone && { helpPhone }) };
  }

  /**
   * The trip's driver reports a delay or asks the school for help. The latest
   * delay (by its time) is kept on the trip; a resent event with the same
   * mutationId changes nothing. Help is audited as TRANSPORT_HELP_RAISED and
   * shows on the school's live view; no message is sent to anyone.
   */
  async recordEvent(routeId: string, tripId: string, body: TripEventDto, context: RequestContext): Promise<TripEventResult> {
    const { schoolId } = body;
    const client = await this.open(context);
    await tripEventsOn(context);
    const trip = await this.dynamoDb.getItem<LiveTrip>(client, context.tenantId, BusKeys.live(schoolId, routeId), true);
    const now = new Date();
    if (!trip || trip.tripId !== tripId || tripDone(trip, now)) throw tripEnded(routeId, tripId);
    if (trip.driverUserId !== context.userId) {
      throw new ForbiddenException({ code: 'TRANSPORT_NOT_TRIP_DRIVER', message: 'Only the driver who started this trip can report on it', meta: { tripId } });
    }
    if (!scanTimeUsable(body.at, trip.startedAt, now)) {
      throw new BadRequestException({ code: 'TRANSPORT_EVENT_TIME_OUTSIDE_TRIP', message: 'The time is outside this trip', meta: { tripId } });
    }
    const at = new Date(body.at).toISOString();
    const values: Record<string, unknown> = { ':trip': tripId, ':me': context.userId, ':at': at };
    let update: string;
    let condition = 'tripId = :trip AND driverUserId = :me';
    if (body.kind === 'delay') {
      values[':m'] = body.minutes;
      update = 'SET delayMinutes = :m, delayAt = :at';
      if (body.reason) {
        values[':r'] = body.reason;
        update += ', delayReason = :r';
      } else update += ' REMOVE delayReason';
      condition += ' AND (attribute_not_exists(delayAt) OR delayAt < :at)';
    } else {
      update = 'SET helpAt = :at';
    }
    let result: TripEventResult['result'] = 'recorded';
    try {
      const outcome = await this.audit.commit(client, context, [{ Update: {
        TableName: this.table(), Key: this.key(context, trip.entityKey),
        UpdateExpression: update, ConditionExpression: condition, ExpressionAttributeValues: values,
      } }], [{
        schoolId, mutationId: body.mutationId,
        action: body.kind === 'delay' ? 'TRANSPORT_DELAY_REPORTED' : 'TRANSPORT_HELP_RAISED',
        target: { type: 'transport_route', id: routeId },
        after: body.kind === 'delay' ? { tripId, minutes: body.minutes, ...(body.reason && { reason: body.reason }), at } : { tripId, at },
        ttl: rideExpiry(trip.startedAt),
      }]);
      if (outcome !== 'committed') result = 'replayed';
    } catch (error) {
      if (!failedAt(error, 0)) throw error;
      if (body.kind !== 'delay') throw tripEnded(routeId, tripId);
      result = 'kept';
    }
    const fresh = await this.dynamoDb.getItem<LiveTrip>(client, context.tenantId, trip.entityKey, true);
    if (!fresh || fresh.tripId !== tripId) throw tripEnded(routeId, tripId);
    const helpPhone = await this.helpPhone(client, schoolId, context);
    return { result, trip: { ...view(fresh, now, { events: true, help: true }), ...(helpPhone && { helpPhone }) } };
  }

  // ── stand-in bus and help phone (transport office) ──────────────────────

  /** A replacement vehicle (and driver) for one school day and direction; it must seat the route's riders. */
  async setStandIn(routeId: string, body: StandInDto, context: RequestContext): Promise<TransportStandIn> {
    const { schoolId } = body;
    const client = await this.open(context);
    await tripEventsOn(context);
    const route = await this.dynamoDb.getItem<TransportRoute>(client, context.tenantId, TransportKeys.route(schoolId, routeId), true);
    if (!route || !route.isActive) throw new NotFoundException({ code: 'TRANSPORT_ROUTE_NOT_FOUND', message: 'No such route at this school', meta: { routeId } });
    if (body.date < (await this.schoolToday(context))) {
      throw new BadRequestException({ code: 'TRANSPORT_STANDIN_DATE_PAST', message: 'A stand-in bus is set for today or a later day', meta: { date: body.date } });
    }
    const vehicle = await this.dynamoDb.getItem<TransportVehicle>(client, context.tenantId, TransportKeys.vehicle(schoolId, body.vehicleId), true);
    if (!vehicle) throw new NotFoundException({ code: 'TRANSPORT_VEHICLE_NOT_FOUND', message: 'No such vehicle at this school', meta: { vehicleId: body.vehicleId } });
    seatsFor(vehicle, route);
    if (body.driverStaffId && !(await this.identityClient.getStaffIfExists(body.driverStaffId, context))) {
      throw new NotFoundException({ code: 'TRANSPORT_STAFF_NOT_FOUND', message: 'No staff member has this id', meta: { staffId: body.driverStaffId } });
    }
    const row: TransportStandIn = {
      tenantId: context.tenantId, entityKey: TripEventKeys.standIn(schoolId, routeId, body.date, body.direction), entityType: 'TRANSPORT_STANDIN',
      schoolId, routeId, date: body.date, direction: body.direction, vehicleId: body.vehicleId,
      ...(body.driverStaffId && { driverStaffId: body.driverStaffId }),
      updatedAt: new Date().toISOString(), updatedBy: context.userId, ttl: standInExpiry(body.date),
    };
    await this.audit.commit(client, context, [{ Put: { TableName: this.table(), Item: row } }], [{
      schoolId, action: 'TRANSPORT_STANDIN_SET', target: { type: 'transport_route', id: routeId },
      after: { date: body.date, direction: body.direction, vehicleId: body.vehicleId, ...(body.driverStaffId && { driverStaffId: body.driverStaffId }) },
    }]);
    return row;
  }

  async clearStandIn(routeId: string, body: ClearStandInDto, context: RequestContext): Promise<void> {
    const { schoolId } = body;
    const client = await this.open(context);
    await tripEventsOn(context);
    try {
      await this.audit.commit(client, context, [{ Delete: {
        TableName: this.table(), Key: this.key(context, TripEventKeys.standIn(schoolId, routeId, body.date, body.direction)),
        ConditionExpression: 'attribute_exists(entityKey)',
      } }], [{ schoolId, action: 'TRANSPORT_STANDIN_CLEARED', target: { type: 'transport_route', id: routeId }, before: { date: body.date, direction: body.direction } }]);
    } catch (error) {
      if (failedAt(error, 0)) throw new NotFoundException({ code: 'TRANSPORT_STANDIN_NOT_FOUND', message: 'No stand-in bus is set for this day and direction', meta: { routeId } });
      throw error;
    }
  }

  async settings(schoolId: string, context: RequestContext): Promise<TransportSettingsView> {
    const client = await this.open(context);
    await tripEventsOn(context);
    const row = await this.dynamoDb.getItem<TransportSettings>(client, context.tenantId, TripEventKeys.settings(schoolId), true);
    return { schoolId, transportPhone: row?.transportPhone ?? null, ...(row && { updatedAt: row.updatedAt }) };
  }

  /** A bus is stopped only at a school that is also warned 60 and 30 days before a paper runs out. */
  private async paperGateOn(context: RequestContext): Promise<boolean> {
    return (await academicFlagOn('acadVehiclePaperGate', context.tenantId)) && academicFlagOn('acadPaperExpiryWarnings', context.tenantId);
  }

  private async refuseLapsed(
    client: DynamoDBDocumentClient, schoolId: string, vehicleId: string, starting: { routeId: string; direction: string }, context: RequestContext,
  ): Promise<void> {
    const every = <T>(prefix: string) => queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.dynamoDb.query<T>(client, context.tenantId, prefix, undefined, undefined, undefined, limit, startKey);
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
    const [documents, overrides, today] = await Promise.all([
      every<RecordDocumentEntity>(recordDocumentPrefix('vehicle', vehicleId)),
      every<PaperOverride>(paperOverridePrefix(schoolId, vehicleId)),
      this.schoolToday(context),
    ]);
    const lapsed = lapsedPapers(schoolId, documents, overrides, today, starting);
    if (lapsed.length) {
      throw new ConflictException({ code: 'TRANSPORT_VEHICLE_PAPER_LAPSED', message: 'A paper of this bus has lapsed; ask the transport office', meta: { vehicleId, ...lapsed[0], lapsed } });
    }
  }

  async overridePaper(vehicleId: string, body: PaperOverrideDto, context: RequestContext): Promise<{ vehicleId: string; kind: string; until: string }> {
    const { schoolId, kind, until, reason, trip } = body;
    const client = await this.open(context);
    if (!(await this.paperGateOn(context))) {
      throw new NotFoundException({ code: 'TRANSPORT_PAPER_GATE_DISABLED', message: 'The paper check is not turned on for this school', meta: { flag: 'acadVehiclePaperGate' } });
    }
    if (!(await this.dynamoDb.getItem<TransportVehicle>(client, context.tenantId, TransportKeys.vehicle(schoolId, vehicleId), true))) {
      throw new NotFoundException({ code: 'TRANSPORT_VEHICLE_NOT_FOUND', message: 'No such vehicle at this school', meta: { vehicleId } });
    }
    await this.mayOverridePaper(client, schoolId, vehicleId, context);
    const today = await this.schoolToday(context);
    const last = new Date(Date.parse(`${today}T00:00:00Z`) + PAPER_OVERRIDE_MAX_DAYS * 86_400_000).toISOString().slice(0, 10);
    if (trip && until !== today) {
      throw new BadRequestException({ code: 'TRANSPORT_PAPER_OVERRIDE_RANGE', message: 'A one-trip override is for today', meta: { from: today, to: today } });
    }
    if (until < today || until > last) {
      throw new BadRequestException({ code: 'TRANSPORT_PAPER_OVERRIDE_RANGE', message: `An override runs from today for at most ${PAPER_OVERRIDE_MAX_DAYS} days`, meta: { from: today, to: last } });
    }
    const row: PaperOverride = {
      tenantId: context.tenantId, entityKey: paperOverrideKey(schoolId, vehicleId, kind, trip), entityType: 'TRANSPORT_PAPER_OVERRIDE',
      schoolId, vehicleId, kind, until, reason, ...(trip && { trip }), updatedAt: new Date().toISOString(), updatedBy: context.userId,
    };
    await this.audit.commit(client, context, [{ Put: { TableName: this.table(), Item: row } }], [{
      schoolId, action: 'TRANSPORT_PAPER_OVERRIDDEN', target: { type: 'transport_vehicle', id: vehicleId }, after: { kind, until, ...(trip && { trip }) }, reason,
    }]);
    return { vehicleId, kind, until };
  }

  /**
   * The school's leaders, or office staff with the transport office's right.
   * Never the driver or aide of this bus, of a route using it or of today's
   * stand-in: nobody lets their own lapsed bus go.
   */
  private async mayOverridePaper(client: DynamoDBDocumentClient, schoolId: string, vehicleId: string, context: RequestContext): Promise<void> {
    const refused = new ForbiddenException({ code: 'TRANSPORT_PAPER_OVERRIDE_NOT_ALLOWED', message: "Only a school leader or the transport office can let this bus go, and never its own crew", meta: { vehicleId } });
    const can = (action: string) => this.identityClient.checkPermission(context.userId, 'transport', action, schoolId, context).then((r) => asked(r).allowed);
    const httpContext = { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role };
    const held = await this.identityClient.getUserRole(context.userId, schoolId, httpContext as never, context.email, context.emailVerified);
    const staffId = held?.staffId ?? (await this.identityClient.getOwnStaffId(context.userId, context)).staffId;
    const leader = await can('manage');
    if (!leader) {
      const staff = staffId ? await this.identityClient.getStaffIfExists(staffId, context) : null;
      if (staff?.role !== 'admin_staff' || !(await can('edit'))) throw refused;
    }
    if (staffId && (await this.crewOfVehicle(client, schoolId, vehicleId, context)).has(staffId)) throw refused;
  }

  private async crewOfVehicle(client: DynamoDBDocumentClient, schoolId: string, vehicleId: string, context: RequestContext): Promise<Set<string>> {
    const [vehicle, routes, today] = await Promise.all([
      this.dynamoDb.getItem<TransportVehicle>(client, context.tenantId, TransportKeys.vehicle(schoolId, vehicleId), true),
      queryEveryPage<TransportRoute>(async (startKey, limit) => {
        const page = await this.dynamoDb.query<TransportRoute>(client, context.tenantId, TransportKeys.routePrefix(schoolId), undefined, undefined, undefined, limit, startKey);
        return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
      }),
      this.schoolToday(context),
    ]);
    const crew: Array<string | undefined> = [vehicle?.driverStaffId, vehicle?.aideStaffId];
    await Promise.all(routes.map(async (route) => {
      const standIns = await Promise.all(BUS_TRIP_DIRECTIONS.map((direction) =>
        this.dynamoDb.getItem<TransportStandIn>(client, context.tenantId, TripEventKeys.standIn(schoolId, route.routeId, today, direction), true)));
      const standingIn = standIns.filter((s) => s?.vehicleId === vehicleId);
      if (route.vehicleId === vehicleId || standingIn.length) crew.push(route.driverStaffId, route.aideStaffId, ...standingIn.map((s) => s!.driverStaffId));
    }));
    return new Set(crew.filter((id): id is string => !!id));
  }

  /** The number a driver calls for help; null goes back to the school's own phone. */
  async saveSettings(body: TransportSettingsDto, context: RequestContext): Promise<TransportSettings> {
    const { schoolId } = body;
    const client = await this.open(context);
    await tripEventsOn(context);
    const row: TransportSettings = {
      tenantId: context.tenantId, entityKey: TripEventKeys.settings(schoolId), entityType: 'TRANSPORT_SETTINGS', schoolId,
      ...(body.transportPhone && { transportPhone: body.transportPhone }),
      updatedAt: new Date().toISOString(), updatedBy: context.userId,
    };
    await this.audit.commit(client, context, [{ Put: { TableName: this.table(), Item: row } }], [{
      schoolId, action: 'TRANSPORT_SETTINGS_CHANGED', target: { type: 'transport_settings', id: schoolId }, after: { transportPhoneSet: !!body.transportPhone },
    }]);
    return row;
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
    if (!trip || trip.tripId !== tripId || tripDone(trip, now)) throw tripEnded(routeId, tripId);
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
    const now = new Date();
    const handovers = await academicFlagOn('acadTransportHandovers', context.tenantId);
    // With handovers on, taps queued without signal still arrive after the trip has closed.
    const { trip, log, running, endsAt } = await this.tripFor(client, schoolId, routeId, tripId, handovers, now, context);
    const aidesOn = await academicFlagOn('acadBusAides', context.tenantId);
    const crewRole = await this.crewOfTrip(client, trip, aidesOn, context);
    // At the school gate the transport office may say a child got on, and take that back. Hand-overs stay with the crew.
    const office = !crewRole && (asked(await this.identityClient.checkPermission(context.userId, 'transport', 'edit', schoolId, context))).allowed;
    // Once a trip is over the office can record a drop the crew missed, or take a wrong tap back.
    const after = office && handovers && !running;
    const gate = office && !after && await academicFlagOn('acadTransportGateBoarding', context.tenantId);
    const crew = crewRole ?? (after || gate ? 'office' as const : null);
    if (!crew) {
      throw new ForbiddenException({ code: 'TRANSPORT_NOT_TRIP_DRIVER', message: 'Only the driver who started this trip, or the bus aide, can record its riders', meta: { tripId } });
    }
    const riders = new Map<string, TransportRider | null>();
    const stops = running && !gate && await this.stopTimesOn(context) ? new StopWriter(this, client, trip, context) : null;
    const results: BoardingScanResult[] = [];
    for (const scan of body.scans) {
      const refused = (code: string, studentId?: string): BoardingScanResult => ({ mutationId: scan.mutationId, ...(studentId && { studentId }), result: 'refused', code });
      if (after && scan.event !== 'dropped' && scan.event !== 'undo') { results.push(refused('TRANSPORT_OFFICE_CORRECTION_ONLY', scan.studentId)); continue; }
      if (gate && !(scan.event === 'boarded' || (scan.event === 'undo' && scan.undoes === 'boarded'))) {
        results.push(refused('TRANSPORT_GATE_BOARDING_ONLY', scan.studentId)); continue;
      }
      if (scan.studentId && !aidesOn && !gate && !after) { results.push(refused('TRANSPORT_AIDES_DISABLED', scan.studentId)); continue; }
      const studentId = scan.studentId ?? (scan.code ? parseStudentCardCode(scan.code) : null);
      if (!studentId) { results.push(refused('TRANSPORT_SCAN_CODE_INVALID')); continue; }
      if (!scanTimeUsable(scan.at, trip.startedAt, now) || (!after && Date.parse(scan.at) > endsAt)) { results.push(refused('TRANSPORT_SCAN_TIME_OUTSIDE_TRIP', studentId)); continue; }
      if (!riders.has(studentId)) {
        riders.set(studentId, await this.dynamoDb.getItem<TransportRider>(client, context.tenantId, TransportKeys.rider(schoolId, routeId, studentId), true));
      }
      const rider = riders.get(studentId);
      if (!rider) { results.push(refused('TRANSPORT_SCAN_NOT_ON_ROUTE', studentId)); continue; }
      const extra = scan.event === 'notAtStop' || scan.event === 'staysOnBus' || scan.event === 'undo' || scan.handedToCollectorId || scan.handedTo;
      if (!handovers && extra) { results.push(refused('TRANSPORT_HANDOVERS_DISABLED', studentId)); continue; }
      // The office takes back only what it recorded: a crew tap says the child is on the bus.
      if (gate && scan.event === 'undo'
        && !(await this.dynamoDb.getItem<Ride>(client, context.tenantId, BusKeys.ride(schoolId, tripId, studentId), true))?.officeBoarded) {
        results.push(refused('TRANSPORT_GATE_OWN_ONLY', studentId)); continue;
      }
      const handover = handovers && scan.event === 'dropped' ? await this.handover(client, trip, rider, scan, { date: log?.date, office: after }, context) : undefined;
      if (typeof handover === 'string') { results.push(refused(handover, studentId)); continue; }
      const result = await this.writeRide(client, trip, studentId, scan, crew, handovers, handover, after, context);
      results.push({ mutationId: scan.mutationId, studentId, result });
      // The first scan at a rider's own stop says the bus reached it, unless the phone already said so earlier.
      const stopId = trip.direction === 'to_school' && scan.event === 'boarded' ? rider.pickupStopId
        : trip.direction === 'from_school' && scan.event === 'dropped' ? rider.dropStopId : undefined;
      if (stops && result === 'recorded' && stopId) await stops.record(stopId, 'reached', new Date(scan.at).toISOString());
    }
    return { results };
  }

  /**
   * Who takes the child at a drop. On the way home every drop names someone
   * allowed: a listed collector or guardian, the child alone where the family
   * allows it, or the school after `staysOnBus`. Returns the refusal code.
   */
  private async handover(
    client: DynamoDBDocumentClient, trip: LiveTrip, rider: TransportRider, scan: BoardingScansDto['scans'][number],
    { date, office }: { date?: string; office: boolean }, context: RequestContext,
  ): Promise<Pick<Ride, 'handedTo' | 'handedToCollectorId' | 'handedToName' | 'handedStopId'> | string | undefined> {
    if (scan.handedToCollectorId) {
      const known = await this.collectors.listCollectorsForRiders(trip.schoolId, [rider.studentId], date ?? await this.schoolToday(context), context);
      const person = known[rider.studentId]?.items.find((i) => i.collectorId === scan.handedToCollectorId);
      if (!person) return 'TRANSPORT_COLLECTOR_NOT_LISTED';
      return { handedTo: 'collector', handedToCollectorId: person.collectorId, handedToName: person.name, handedStopId: rider.dropStopId };
    }
    if (scan.handedTo === 'alone') {
      if (!rider.mayWalkHome) return 'TRANSPORT_WALK_HOME_NOT_ALLOWED';
      const { walkHomeFromGrade } = await savedRules(this.dynamoDb, client, context, trip.schoolId);
      if (walkHomeFromGrade) {
        const student = (await this.students(client, [rider.studentId], context)).get(rider.studentId);
        if (!gradeMayWalkHome(student?.currentGradeLevel, walkHomeFromGrade)) return 'TRANSPORT_WALK_HOME_GRADE';
      }
      return { handedTo: 'alone', handedStopId: rider.dropStopId };
    }
    if (trip.direction !== 'from_school') return undefined;
    if (scan.handedTo !== 'school') return 'TRANSPORT_HANDOVER_NEEDED';
    if (office) return { handedTo: 'school' };
    const ride = await this.dynamoDb.getItem<Ride>(client, context.tenantId, BusKeys.ride(trip.schoolId, trip.tripId, rider.studentId), true);
    return ride?.staysOnBusAt ? { handedTo: 'school' } : 'TRANSPORT_HANDOVER_NEEDED';
  }

  private async writeRide(
    client: DynamoDBDocumentClient, trip: LiveTrip, studentId: string,
    scan: BoardingScansDto['scans'][number], crew: Crew | 'office', handovers: boolean, handover: Pick<Ride, 'handedTo' | 'handedToCollectorId' | 'handedToName' | 'handedStopId'> | undefined, late: boolean, context: RequestContext,
  ): Promise<'recorded' | 'kept'> {
    if (scan.event === 'undo') return this.undoRide(client, trip, studentId, scan, crew, late, context);
    const event = scan.event;
    const at = new Date(scan.at).toISOString();
    const field = SCAN_FIELD[event];
    // The last drop wins and every other event keeps its first time, whatever order a queue arrives in.
    const keeps = event === 'dropped' ? '#f < :at' : '#f > :at';
    const key = BusKeys.ride(trip.schoolId, trip.tripId, studentId);
    // A tap taken back stays back: only a later tap counts again, and the family hears about it again.
    const undone = handovers
      ? (await this.dynamoDb.getItem<Ride & Record<string, string>>(client, context.tenantId, key, true))?.[`undone_${field}`] as string | undefined
      : undefined;
    const extra = Object.entries(handover ?? {});
    const office = crew === 'office';
    // Whose boarding it is: the office's mark never replaces a crew tap, and any crew tap takes the mark off.
    const mark = event !== 'boarded' ? '' : office ? ', officeBoarded = :yes' : ' REMOVE officeBoarded';
    const free = office ? 'attribute_not_exists(#f)' : `attribute_not_exists(#f) OR ${keeps}`;
    try {
      const outcome = await this.audit.commit(client, context, [{ Update: {
        TableName: this.table(),
        Key: this.key(context, key),
        UpdateExpression: `SET #f = :at, ${extra.map(([k]) => `${k} = :${k}, `).join('')}entityType = :type, schoolId = :school, routeId = :route, tripId = :trip, studentId = :student, direction = :dir, driverUserId = :driver, #ttl = :ttl${mark}`,
        ConditionExpression: handovers ? `(${free}) AND (attribute_not_exists(#u) OR #u < :at)` : free,
        ExpressionAttributeNames: { '#f': field, '#ttl': 'ttl', ...(handovers && { '#u': `undone_${field}` }) },
        ExpressionAttributeValues: {
          ':at': at, ':type': 'TRANSPORT_RIDE', ':school': trip.schoolId, ':route': trip.routeId, ':trip': trip.tripId,
          ':student': studentId, ':dir': trip.direction, ':driver': trip.driverUserId, ':ttl': rideExpiry(trip.startedAt),
          ...Object.fromEntries(extra.map(([k, v]) => [`:${k}`, v])),
          ...(office && event === 'boarded' && { ':yes': true }),
        },
      } }], [{
        schoolId: trip.schoolId, mutationId: scan.mutationId,
        action: SCAN_ACTION[event],
        target: { type: 'student', id: studentId },
        after: { routeId: trip.routeId, tripId: trip.tripId, direction: trip.direction, at, by: crew, via: scan.studentId ? 'tap' : 'card', ...(handover && { handedTo: handover.handedTo, handedToCollectorId: handover.handedToCollectorId }), ...(scan.waitedSeconds !== undefined && { waitedSeconds: scan.waitedSeconds }) },
        ttl: rideExpiry(trip.startedAt),
      }]);
      if (outcome !== 'committed') return 'kept';
    } catch (error) {
      if (!failedAt(error, 0)) throw error;
      if (event === 'boarded' && !office) await this.confirmByCrew(client, key, context);
      return 'kept';
    }
    // A correction made after the trip would read to the family as today's news, so it is not pushed.
    if (!late) await this.alerts.rideRecorded(client, context, trip, studentId, event, at, ...(undone ? [undone] : []));
    return 'recorded';
  }

  /** The crew saw a child the office had already recorded, so the boarding is theirs now. */
  private async confirmByCrew(client: DynamoDBDocumentClient, key: string, context: RequestContext): Promise<void> {
    try {
      await this.audit.commit(client, context, [{ Update: {
        TableName: this.table(), Key: this.key(context, key),
        UpdateExpression: 'REMOVE officeBoarded', ConditionExpression: 'attribute_exists(officeBoarded)',
      } }], []);
    } catch (error) {
      if (!failedAt(error, 0)) throw error;
    }
  }

  /** Takes back a tap made no later than this undo; a tap made after it stands. */
  private async undoRide(
    client: DynamoDBDocumentClient, trip: LiveTrip, studentId: string, scan: BoardingScansDto['scans'][number], crew: Crew | 'office', late: boolean, context: RequestContext,
  ): Promise<'recorded' | 'kept'> {
    const at = new Date(scan.at).toISOString();
    const undoes = scan.undoes!;
    const field = SCAN_FIELD[undoes];
    const key = BusKeys.ride(trip.schoolId, trip.tripId, studentId);
    const had = await this.dynamoDb.getItem<Ride>(client, context.tenantId, key, true);
    try {
      const outcome = await this.audit.commit(client, context, [{ Update: {
        TableName: this.table(),
        Key: this.key(context, key),
        UpdateExpression: `SET #u = :at, entityType = :type, schoolId = :school, routeId = :route, tripId = :trip, studentId = :student, direction = :dir, driverUserId = :driver, #ttl = :ttl REMOVE #f${undoes === 'dropped' ? ', handedTo, handedToCollectorId, handedToName, handedStopId' : ', officeBoarded'}`,
        ConditionExpression: `(attribute_not_exists(#f) OR #f <= :at) AND (attribute_not_exists(#u) OR #u < :at)${crew === 'office' && undoes === 'boarded' ? ' AND attribute_exists(officeBoarded)' : ''}`,
        ExpressionAttributeNames: { '#f': field, '#u': `undone_${field}`, '#ttl': 'ttl' },
        ExpressionAttributeValues: {
          ':at': at, ':type': 'TRANSPORT_RIDE', ':school': trip.schoolId, ':route': trip.routeId, ':trip': trip.tripId,
          ':student': studentId, ':dir': trip.direction, ':driver': trip.driverUserId, ':ttl': rideExpiry(trip.startedAt),
        },
      } }], [{
        schoolId: trip.schoolId, mutationId: scan.mutationId, action: 'TRANSPORT_SCAN_UNDONE',
        target: { type: 'student', id: studentId },
        before: had ? { ...rideTimes(had), handedTo: had.handedTo, handedToCollectorId: had.handedToCollectorId } : {},
        after: { routeId: trip.routeId, tripId: trip.tripId, undoes, at, by: crew },
        ttl: rideExpiry(trip.startedAt),
      }]);
      if (outcome !== 'committed') return 'kept';
    } catch (error) {
      if (failedAt(error, 0)) return 'kept';
      throw error;
    }
    if (had?.[field] && !late) await this.alerts.rideUndone(client, context, trip, studentId, undoes, at);
    return 'recorded';
  }

  /**
   * #2436 — the trip's driver says when the bus reached or left each stop.
   * Only stops of the route and times inside the trip are kept; the earliest
   * reach and the latest leave of a stop win, so a resent queue changes
   * nothing. No audit row per event, as with location fixes. Reaching the
   * route's learned last stop brings the trip's close time forward.
   */
  async recordStops(routeId: string, tripId: string, body: TripStopEventsDto, context: RequestContext): Promise<{ results: TripStopEventResult[] }> {
    const { schoolId } = body;
    const client = await this.openStopTimes(context);
    const trip = await this.dynamoDb.getItem<LiveTrip>(client, context.tenantId, BusKeys.live(schoolId, routeId), true);
    const now = new Date();
    if (!trip || trip.tripId !== tripId || tripDone(trip, now)) throw tripEnded(routeId, tripId);
    if (trip.driverUserId !== context.userId) {
      throw new ForbiddenException({ code: 'TRANSPORT_NOT_TRIP_DRIVER', message: 'Only the driver who started this trip can send its stops', meta: { tripId } });
    }
    const route = await this.dynamoDb.getItem<TransportRoute>(client, context.tenantId, TransportKeys.route(schoolId, routeId), true);
    const known = new Set((route?.stops ?? []).map((s) => s.stopId));
    const writer = new StopWriter(this, client, trip, context);
    const results: TripStopEventResult[] = [];
    for (const event of body.events) {
      const refused = (code: string): TripStopEventResult => ({ mutationId: event.mutationId, stopId: event.stopId, result: 'refused', code });
      if (!known.has(event.stopId)) { results.push(refused('TRANSPORT_STOP_UNKNOWN')); continue; }
      if (!scanTimeUsable(event.at, trip.startedAt, now)) { results.push(refused('TRANSPORT_STOP_TIME_OUTSIDE_TRIP')); continue; }
      results.push({ mutationId: event.mutationId, stopId: event.stopId, result: await writer.record(event.stopId, event.kind, new Date(event.at).toISOString()) });
    }
    return { results };
  }

  /** #2436 — the route's learned stop times in a direction, from its last trips (not the one running). */
  async stopTimes(routeId: string, query: StopTimesQueryDto, context: RequestContext): Promise<{ items: LearnedStopTime[] }> {
    const { schoolId, direction } = query;
    const client = await this.openStopTimes(context);
    const route = await this.dynamoDb.getItem<TransportRoute>(client, context.tenantId, TransportKeys.route(schoolId, routeId), true);
    if (!route) throw new NotFoundException({ code: 'TRANSPORT_ROUTE_NOT_FOUND', message: 'No such route at this school', meta: { routeId } });
    const running = await this.dynamoDb.getItem<LiveTrip>(client, context.tenantId, BusKeys.live(schoolId, routeId), true);
    return { items: await this.learned(client, context, schoolId, routeId, direction, running?.tripId) };
  }

  /**
   * #2436 — the riders of a trip who got on and were never marked off, running
   * or ended (a trip the server closed included), while the ride rows last.
   * School-wide staff only.
   */
  async unaccounted(schoolId: string, routeId: string, tripId: string, context: RequestContext): Promise<{ tripId: string; running: boolean; items: UnaccountedRider[] }> {
    const client = await this.openStopTimes(context);
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const [rides, live] = await Promise.all([
      queryEveryPage<Ride>(async (startKey, pageSize) => {
        const r = await this.dynamoDb.query<Ride>(client, context.tenantId, BusKeys.ridePrefix(schoolId, tripId), undefined, undefined, undefined, pageSize, startKey);
        return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
      }, 200),
      this.dynamoDb.getItem<LiveTrip>(client, context.tenantId, BusKeys.live(schoolId, routeId), true),
    ]);
    // Where a child is goes to the leaders, the transport office and that trip's crew, no other school-wide role.
    const leader = scope.type === 'school' && !!scope.role && LEADER_ROLES.has(scope.role);
    if (!leader && !(asked(await this.identityClient.checkPermission(context.userId, 'transport', 'manage', schoolId, context))).allowed) {
      // Once the trip has ended, its driver is the one its ride rows name.
      const trip = live?.tripId === tripId ? live : { schoolId, routeId, driverUserId: rides.find((r) => r.routeId === routeId && r.driverUserId)?.driverUserId ?? '' };
      if (!(await this.crewOfTrip(client, trip, await academicFlagOn('acadBusAides', context.tenantId), context))) {
        throw new ForbiddenException({ code: 'TRANSPORT_LIVE_SCHOOL_ONLY', message: 'Only school leaders, the transport office and the trip\'s crew see who is not accounted for', meta: {} });
      }
    }
    const items = rides
      .filter((r) => r.routeId === routeId)
      .filter((r) => onBoard([r]).length)
      .map((r) => ({ studentId: r.studentId, boardedAt: (r.boardedAt ?? r.staysOnBusAt) as string }))
      .sort((a, b) => a.boardedAt.localeCompare(b.boardedAt));
    return { tripId, running: live?.tripId === tripId, items };
  }

  /** The crew walked to the back and found no one; refused while a rider has boarded and not been dropped. */
  async emptyCheck(routeId: string, tripId: string, body: EmptyCheckDto, context: RequestContext): Promise<{ tripId: string; emptyCheckedAt: string }> {
    const { schoolId } = body;
    const client = await this.open(context);
    await this.assertHandovers(context);
    const now = new Date();
    const { trip, log, running, endsAt } = await this.tripFor(client, schoolId, routeId, tripId, true, now, context);
    const crewRole = await this.crewOfTrip(client, trip, await academicFlagOn('acadBusAides', context.tenantId), context);
    // The office records a check the crew never did, once the trip is over, and is named as having done so.
    const after = !crewRole && !running && (asked(await this.identityClient.checkPermission(context.userId, 'transport', 'edit', schoolId, context))).allowed;
    const crew = crewRole ?? (after ? 'office' as const : null);
    if (!crew) {
      throw new ForbiddenException({ code: 'TRANSPORT_NOT_TRIP_DRIVER', message: 'Only the driver who started this trip, or the bus aide, can check the bus', meta: { tripId } });
    }
    if (!scanTimeUsable(body.checkedAt, trip.startedAt, now) || (!after && Date.parse(body.checkedAt) > endsAt)) {
      throw new BadRequestException({ code: 'TRANSPORT_SCAN_TIME_OUTSIDE_TRIP', message: 'The check time is outside this trip', meta: { tripId } });
    }
    const left = onBoard(await this.every<Ride>(client, BusKeys.ridePrefix(schoolId, tripId), context));
    if (left.length) {
      throw new ConflictException({ code: 'TRANSPORT_RIDERS_UNACCOUNTED', message: 'Some riders have not been handed over', meta: { studentIds: left.map((r) => r.studentId) } });
    }
    const at = new Date(body.checkedAt).toISOString();
    const update = (entityKey: string, expression: string, values: Record<string, unknown>): TransactItem => ({ Update: {
      TableName: this.table(), Key: this.key(context, entityKey), UpdateExpression: expression,
      ConditionExpression: 'tripId = :trip', ExpressionAttributeValues: { ':at': at, ':trip': tripId, ...values },
    } });
    const writes = [
      ...(running ? [update(BusKeys.live(schoolId, routeId), 'SET emptyCheckedAt = :at', {})] : []),
      ...(log ? [update(log.entityKey, `SET emptyCheckedAt = :at, checkedByUserId = :user, checkedByRole = :role${running ? '' : ', recordedLateAt = :now'}`, { ':user': context.userId, ':role': crew, ...(!running && { ':now': now.toISOString() }) })] : []),
      // Families read the last check as the bus's latest: a check received after the trip closed stays on that trip's record.
      ...(running ? [{ Put: { TableName: this.table(), Item: {
        tenantId: context.tenantId, entityKey: BusKeys.lastCheck(schoolId, routeId), entityType: 'TRANSPORT_LAST_CHECK', schoolId, routeId, checkedAt: at, checkedByUserId: context.userId,
      } } }] : []),
    ];
    try {
      await this.audit.commit(client, context, writes, [{ schoolId, mutationId: body.mutationId, action: 'TRANSPORT_BUS_CHECKED_EMPTY', target: { type: 'transport_route', id: routeId }, after: { tripId, at, by: crew } }]);
    } catch (error) {
      if (failedAt(error, 0)) throw tripEnded(routeId, tripId);
      throw error;
    }
    return { tripId, emptyCheckedAt: at };
  }

  /** The day's trips and whether each bus was checked empty, for leaders and the transport office. */
  async tripChecks(schoolId: string, date: string | undefined, context: RequestContext): Promise<TripChecksResponseDto> {
    const client = await this.open(context);
    await this.assertHandovers(context);
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const leader = scope.type === 'school' && !!scope.role && LEADER_ROLES.has(scope.role);
    if (!leader && !(asked(await this.identityClient.checkPermission(context.userId, 'transport', 'edit', schoolId, context))).allowed) {
      throw new ForbiddenException({ code: 'TRANSPORT_LIVE_SCHOOL_ONLY', message: 'Only school leaders and the transport office see bus checks', meta: {} });
    }
    const day = date ?? await this.schoolToday(context);
    const logs = await this.every<TripLog>(client, BusKeys.logPrefix(schoolId, day), context);
    const users = [...new Set(logs.flatMap((l) => l.checkedByUserId ?? []))];
    const names = new Map(await Promise.all(users.map(async (id) => [id, firstNameOf(await this.identityClient.getUserDisplayName(id, context))] as const)));
    const items = await Promise.all(logs.sort((a, b) => a.startedAt.localeCompare(b.startedAt)).map(async (l) => {
      const rides = await this.every<Ride>(client, BusKeys.ridePrefix(schoolId, l.tripId), context);
      const over = !!l.endedAt || Date.now() >= tripExpiry(l.startedAt) * 1000;
      const name = l.checkedByUserId ? names.get(l.checkedByUserId) : undefined;
      return {
        tripId: l.tripId, routeId: l.routeId, direction: l.direction, startedAt: l.startedAt,
        ...(l.endedAt && { endedAt: l.endedAt }), ...(l.endedBy && { endedBy: l.endedBy }),
        status: checkedEmpty(l.emptyCheckedAt, rides) ? 'checked' as const : over ? 'missed' as const : 'open' as const,
        ...(l.emptyCheckedAt && { checkedAt: l.emptyCheckedAt, checkedBy: { role: l.checkedByRole!, ...(name && { name }) } }),
        ...(l.recordedLateAt && { recordedLateAt: l.recordedLateAt }),
        leftOnBoard: onBoard(rides).map((r) => r.studentId),
      };
    }));
    return { date: day, items };
  }

  /** The driver ends the trip, or a transport manager ends a trip left running; the position is deleted. */
  async endTrip(schoolId: string, routeId: string, tripId: string, context: RequestContext): Promise<void> {
    const client = await this.open(context);
    const trip = await this.dynamoDb.getItem<LiveTrip>(client, context.tenantId, BusKeys.live(schoolId, routeId), true);
    if (!trip || trip.tripId !== tripId) throw tripEnded(routeId, tripId);
    if (trip.driverUserId !== context.userId && !(asked(await this.identityClient.checkPermission(context.userId, 'transport', 'manage', schoolId, context))).allowed) {
      throw new ForbiddenException({ code: 'TRANSPORT_NOT_TRIP_DRIVER', message: 'Only the driver who started this trip, or the transport office, can end it', meta: { tripId } });
    }
    const endedBy: TripEndedBy = trip.driverUserId === context.userId ? 'driver' : 'office';
    const handovers = await academicFlagOn('acadTransportHandovers', context.tenantId);
    // The driver cannot finish a trip before someone has walked to the back. The office can, and it shows as missed.
    if (endedBy === 'driver' && handovers) {
      const rides = await this.every<Ride>(client, BusKeys.ridePrefix(schoolId, tripId), context);
      if (!checkedEmpty(trip.emptyCheckedAt, rides)) {
        throw new ConflictException({ code: 'TRANSPORT_EMPTY_CHECK_NEEDED', message: 'Check that no one is on board before ending the trip', meta: { tripId, studentIds: onBoard(rides).map((r) => r.studentId) } });
      }
    }
    const closed = await this.logEnd(client, trip, endedBy, new Date(), context);
    const stamp = (await this.stopTimesOn(context)) ? [this.endStamp(trip, endedBy, new Date(), context)] : [];
    try {
      await this.audit.commit(client, context, [{ Delete: {
        TableName: this.table(), Key: this.key(context, trip.entityKey),
        ConditionExpression: 'tripId = :trip', ExpressionAttributeValues: { ':trip': tripId },
      } }, ...stamp, ...closed], [{ schoolId, action: 'TRANSPORT_TRIP_ENDED', target: { type: 'transport_route', id: routeId }, after: { tripId, endedBy } }]);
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
    const trips = await this.liveTrips(client, schoolId, context);
    await Promise.all(trips.map((t) => this.closeIfDue(client, t, context, now)));
    const events = await academicFlagOn('acadTransportTripEvents', context.tenantId);
    return { items: await this.views(client, trips.filter((t) => !tripDone(t, now)), context, now, { events, help: true }) };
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
    if (trip) await this.closeIfDue(client, trip, context, now);
    const running = trip && !tripDone(trip, now) ? trip : null;
    const events = await academicFlagOn('acadTransportTripEvents', context.tenantId);
    const live = scope.type !== 'section' && running ? running : null;
    const ride = running
      ? await this.dynamoDb.getItem<Ride>(client, context.tenantId, BusKeys.ride(schoolId, running.tripId, studentId), true)
      : null;
    const handovers = await academicFlagOn('acadTransportHandovers', context.tenantId);
    const names = handovers
      && (await collectorNameReaders(this.dataScope, this.identityClient, this.dynamoDb, client, schoolId, [studentId], context)).has(studentId);
    const [plans, vehicle] = await Promise.all([
      this.plans(client, schoolId, studentId, context),
      route.vehicleId ? this.dynamoDb.getItem<TransportVehicle>(client, context.tenantId, TransportKeys.vehicle(schoolId, route.vehicleId), true) : null,
    ]);
    return {
      studentId, routeId: route.routeId, routeName: route.name,
      pickupStopId: assignment.pickupStopId, dropStopId: assignment.dropStopId, stops: route.stops,
      // Classroom scope (teachers) gets the route but not the live position; see bus-tracking-rules.
      trip: live ? (await this.views(client, [live], context, now, { events, help: scope.type === 'school' }))[0] : null,
      ride: ride ? rideView(ride, route.stops, names) : null,
      ...(handovers && scope.type !== 'section' && { today: await this.ridesToday(client, schoolId, route, studentId, names, context) }),
      ...(events && { crew: live?.crew ? { ...live.crew } : null }),
      bus: vehicle ? { label: vehicle.label, ...busLook(vehicle) } : null,
      ...plans,
    };
  }

  /**
   * #2403 — the routes the caller works as crew: the driver (the route's, or
   * its vehicle's when the route names none) or the bus aide (likewise). Only
   * what boarding needs: stops, riders' names and stops, the running trip and
   * its rides. No family contacts, no fees, no other bus.
   */
  async myTrips(schoolId: string, context: RequestContext): Promise<MyTripsResponseDto> {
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
    const planDate = await this.planDay(context);
    const handovers = await academicFlagOn('acadTransportHandovers', context.tenantId);
    const loaded = await Promise.all(mine.map(async ({ route, vehicle, crewRole }) => {
      const [riders, live] = await Promise.all([
        this.every<TransportRider>(client, TransportKeys.riderPrefix(schoolId, route.routeId), context),
        this.dynamoDb.getItem<LiveTrip>(client, context.tenantId, BusKeys.live(schoolId, route.routeId), true),
      ]);
      const running = live && !tripDone(live, now) ? live : null;
      const rides = running ? await this.every<Ride>(client, BusKeys.ridePrefix(schoolId, running.tripId), context) : [];
      const [notRiding, otherCollector] = planDate ? await Promise.all([
        notRidingOnRoute(this.dynamoDb, client, context.tenantId, schoolId, route.routeId, planDate),
        otherCollectorsOnRoute(this.dynamoDb, client, this.collectors, schoolId, route.routeId, planDate, context),
      ]) : [undefined, undefined];
      const allowed = handovers
        ? await this.collectors.listCollectorsForRiders(schoolId, riders.map((r) => r.studentId), await this.schoolToday(context), context)
        : undefined;
      const lastEmptyCheck = handovers ? await this.lastEmptyCheck(client, schoolId, route.routeId, context) : undefined;
      return { route, vehicle, crewRole, riders, running, rides, notRiding, otherCollector, allowed, lastEmptyCheck };
    }));
    const { busAideRequired, walkHomeFromGrade, noCollectPlace, stopWaitMinutes } = await savedRules(this.dynamoDb, client, context, schoolId);
    const rules = {
      ...(busAideRequired && { busAideRequired }),
      ...(walkHomeFromGrade && { walkHomeFromGrade }),
      ...(noCollectPlace && { noCollectPlace }),
      ...(stopWaitMinutes && { stopWaitMinutes }),
    };
    const riderIds = [...new Set(loaded.flatMap((l) => l.riders.map((r) => r.studentId)))];
    const crewIds = [...new Set(loaded.flatMap(({ route, vehicle }) => [route.driverStaffId ?? vehicle?.driverStaffId, route.aideStaffId ?? vehicle?.aideStaffId])
      .filter((id): id is string => !!id))];
    const [students, photos, names, today] = await Promise.all([
      this.students(client, riderIds, context),
      this.photoVersions(client, schoolId, riderIds, context),
      crewIds.length ? this.identityClient.staffNamesAtSchool(schoolId, crewIds, context) : new Map<string, string>(),
      this.today(schoolId, context),
    ]);
    const letters = await riderSectionLetters(this.dynamoDb, client, context.tenantId, schoolId, students).catch(() => {
      this.logger.warn({ action: 'transport.my_trips_section_unavailable', schoolId });
      return new Map<string, string>();
    });
    const runningTrips = loaded.flatMap((l) => (l.running ? [l.running] : []));
    const events = await academicFlagOn('acadTransportTripEvents', context.tenantId);
    const [views, helpPhone] = await Promise.all([
      this.views(client, runningTrips, context, now, { events, help: true }),
      events && runningTrips.length ? this.helpPhone(client, schoolId, context) : undefined,
    ]);
    const tripByRoute = new Map(views.map((v) => [v.routeId, { ...v, ...(helpPhone && { helpPhone }) }]));
    return {
      items: loaded.map(({ route, vehicle, crewRole, riders, running, rides, notRiding, otherCollector, allowed, lastEmptyCheck }) => {
        const order = new Map(route.stops.map((s, i) => [s.stopId, i]));
        return {
          routeId: route.routeId, routeName: route.name,
          vehicle: vehicle ? { vehicleId: vehicle.vehicleId, label: vehicle.label, ...busLook(vehicle) } : null,
          crewRole, ...crewNames(names, route.driverStaffId ?? vehicle?.driverStaffId, route.aideStaffId ?? vehicle?.aideStaffId), stops: route.stops,
          riders: [...riders]
            .sort((a, b) => (order.get(a.pickupStopId) ?? 999) - (order.get(b.pickupStopId) ?? 999) || a.studentId.localeCompare(b.studentId))
            .map((r) => {
              const student = students.get(r.studentId);
              const photoVersion = photos.get(r.studentId);
              return {
                studentId: r.studentId,
                name: student ? (crewRole === 'aide' ? student.firstName.trim() : fullName(student)) : '',
                ...(student?.currentGradeLevel && { gradeLevel: student.currentGradeLevel }),
                ...(letters.has(r.studentId) && { sectionLetter: letters.get(r.studentId) }),
                ...(photoVersion && { photoVersion }),
                pickupStopId: r.pickupStopId, dropStopId: r.dropStopId,
                ...(notRiding?.has(r.studentId) && { notRiding: notRiding.get(r.studentId) }),
                ...(otherCollector?.has(r.studentId) && { otherCollector: otherCollector.get(r.studentId) }),
                ...(allowed && {
                  collectors: (allowed[r.studentId]?.items ?? []).map((c) => ({ collectorId: c.collectorId, name: c.name, ...(c.relationship && { relationship: c.relationship }) })),
                  neverHandTo: allowed[r.studentId]?.neverHandTo ?? [],
                  mayWalkHome: r.mayWalkHome === true && gradeMayWalkHome(student?.currentGradeLevel, walkHomeFromGrade),
                }),
              };
            }),
          trip: tripByRoute.get(route.routeId) ?? null,
          ...(Object.keys(rules).length > 0 && { rules }),
          ...(busAideRequired && !(route.aideStaffId ?? vehicle?.aideStaffId) && { aideMissing: true }),
          ...(lastEmptyCheck && { lastEmptyCheck }),
          rides: rides.map((r) => ({
            tripId: r.tripId, direction: r.direction, studentId: r.studentId,
            ...rideView(r, route.stops, true),
          })),
        };
      }),
      ...(today && { today }),
    };
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  private stopTimesOn(context: RequestContext): Promise<boolean> {
    return academicFlagOn('acadTransportStopTimes', context.tenantId);
  }

  private async openStopTimes(context: RequestContext): Promise<DynamoDBDocumentClient> {
    const client = await this.open(context);
    if (!(await this.stopTimesOn(context))) {
      throw new NotFoundException({ code: 'TRANSPORT_STOP_TIMES_DISABLED', message: 'Stop times are not turned on for this school', meta: { flag: 'acadTransportStopTimes' } });
    }
    return client;
  }

  /** The trip views; with stop times on, each carries its stops and how late it runs. */
  private async views(client: DynamoDBDocumentClient, trips: LiveTrip[], context: RequestContext, now: Date, opts: { events: boolean; help: boolean }): Promise<TripView[]> {
    if (!trips.length || !(await this.stopTimesOn(context))) return trips.map((t) => view(t, now, opts));
    return Promise.all(trips.map(async (t) => {
      const [row, learned, route] = await Promise.all([
        this.dynamoDb.getItem<TripStopsRow>(client, context.tenantId, BusKeys.stopTimes(t.schoolId, t.routeId, t.direction, t.startedAt, t.tripId), true),
        this.learned(client, context, t.schoolId, t.routeId, t.direction, t.tripId),
        this.dynamoDb.getItem<TransportRoute>(client, context.tenantId, TransportKeys.route(t.schoolId, t.routeId), true),
      ]);
      const late = row ? lateMinutes(row, learned) : undefined;
      const base = view(t, now, opts);
      return { ...base, ...tripStops(t, row, learned, route?.stops ?? [], base.position), ...(late !== undefined && { lateMinutes: late }) };
    }));
  }

  /** The route's last trips in the direction, newest first, as learned stop times. One query, no index. */
  async learned(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, routeId: string, direction: string, skipTripId?: string): Promise<LearnedStopTime[]> {
    const page = await client.send(new QueryCommand({
      TableName: this.table(),
      KeyConditionExpression: 'tenantId = :tenant AND begins_with(entityKey, :prefix)',
      ExpressionAttributeValues: { ':tenant': context.tenantId, ':prefix': BusKeys.stopTimesPrefix(schoolId, routeId, direction) },
      ScanIndexForward: false,
      Limit: STOP_TIMES_TRIPS + 1,
    }));
    const trips = ((page.Items ?? []) as TripStopsRow[]).filter((r) => r.tripId !== skipTripId).slice(0, STOP_TIMES_TRIPS);
    return learnStopTimes(trips);
  }

  /** The trip's stop row exists with empty maps, so a stop's time can be set on its own. */
  async ensureStopsRow(client: DynamoDBDocumentClient, trip: LiveTrip, context: RequestContext): Promise<void> {
    await client.send(new UpdateCommand({
      TableName: this.table(),
      Key: this.key(context, BusKeys.stopTimes(trip.schoolId, trip.routeId, trip.direction, trip.startedAt, trip.tripId)),
      UpdateExpression: 'SET entityType = :type, schoolId = :school, routeId = :route, tripId = :trip, direction = :dir, startedAt = :start, '
        + 'reached = if_not_exists(reached, :empty), #left = if_not_exists(#left, :empty), #ttl = :ttl',
      ExpressionAttributeNames: { '#left': 'left', '#ttl': 'ttl' },
      ExpressionAttributeValues: {
        ':type': 'TRANSPORT_STOP_TIMES', ':school': trip.schoolId, ':route': trip.routeId, ':trip': trip.tripId, ':dir': trip.direction,
        ':start': trip.startedAt, ':empty': {}, ':ttl': rideExpiry(trip.startedAt),
      },
    }));
  }

  /** The earliest reach and the latest leave of a stop win. */
  async writeStopTime(client: DynamoDBDocumentClient, trip: LiveTrip, stopId: string, kind: 'reached' | 'left', at: string, context: RequestContext): Promise<'recorded' | 'kept'> {
    try {
      await client.send(new UpdateCommand({
        TableName: this.table(),
        Key: this.key(context, BusKeys.stopTimes(trip.schoolId, trip.routeId, trip.direction, trip.startedAt, trip.tripId)),
        UpdateExpression: 'SET #m.#s = :at',
        ConditionExpression: `attribute_not_exists(#m.#s) OR #m.#s ${kind === 'reached' ? '>' : '<'} :at`,
        ExpressionAttributeNames: { '#m': kind, '#s': stopId },
        ExpressionAttributeValues: { ':at': at },
      }));
      return 'recorded';
    } catch (error) {
      if ((error as { name?: string }).name === 'ConditionalCheckFailedException') return 'kept';
      throw error;
    }
  }

  /** Brings the trip's close time forward; a later time than the one held changes nothing. */
  async closeSooner(client: DynamoDBDocumentClient, trip: LiveTrip, closeBy: string, context: RequestContext): Promise<void> {
    try {
      await client.send(new UpdateCommand({
        TableName: this.table(),
        Key: this.key(context, trip.entityKey),
        UpdateExpression: 'SET closeBy = :close, #ttl = :ttl',
        ConditionExpression: 'tripId = :trip AND (attribute_not_exists(closeBy) OR closeBy > :close)',
        ExpressionAttributeNames: { '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':close': closeBy, ':ttl': Math.min(trip.ttl, closeTtl(closeBy)), ':trip': trip.tripId },
      }));
    } catch (error) {
      if ((error as { name?: string }).name !== 'ConditionalCheckFailedException') throw error;
    }
  }

  /**
   * #2436 — a trip past the time it closes by is ended as the office would end
   * it: the row and its position go, audited with endedBy 'server' and the
   * actor 'system'. The read that finds it first only triggers the close, so
   * its user is kept as triggeredBy, never as the one who ended the trip.
   * Riders never marked off keep their ride rows to the rows' own expiry.
   */
  private async closeIfDue(client: DynamoDBDocumentClient, trip: LiveTrip, context: RequestContext, now: Date): Promise<void> {
    if (!trip.closeBy || now.getTime() < Date.parse(trip.closeBy)) return;
    try {
      await this.audit.commit(client, { ...context, userId: 'system' }, [{ Delete: {
        TableName: this.table(), Key: this.key(context, trip.entityKey),
        ConditionExpression: 'tripId = :trip', ExpressionAttributeValues: { ':trip': trip.tripId },
      } }, this.endStamp(trip, 'server', now, context), ...await this.logEnd(client, trip, 'server', now, context)], [{
        schoolId: trip.schoolId, action: 'TRANSPORT_TRIP_ENDED', target: { type: 'transport_route', id: trip.routeId },
        after: { tripId: trip.tripId, endedBy: 'server', triggeredBy: context.userId },
      }]);
    } catch (error) {
      if (!failedAt(error, 0)) throw error;
    }
  }

  /** The trip's stop row records who ended it and when, in the same write that ends it. */
  private endStamp(trip: LiveTrip, endedBy: TripEndedBy, now: Date, context: RequestContext): TransactItem {
    return { Update: {
      TableName: this.table(),
      Key: this.key(context, BusKeys.stopTimes(trip.schoolId, trip.routeId, trip.direction, trip.startedAt, trip.tripId)),
      UpdateExpression: 'SET entityType = :type, schoolId = :school, routeId = :route, tripId = :trip, direction = :dir, startedAt = :start, '
        + 'reached = if_not_exists(reached, :empty), #left = if_not_exists(#left, :empty), endedBy = :by, endedAt = :at, #ttl = if_not_exists(#ttl, :ttl)',
      ExpressionAttributeNames: { '#left': 'left', '#ttl': 'ttl' },
      ExpressionAttributeValues: {
        ':type': 'TRANSPORT_STOP_TIMES', ':school': trip.schoolId, ':route': trip.routeId, ':trip': trip.tripId, ':dir': trip.direction,
        ':start': trip.startedAt, ':empty': {}, ':by': endedBy, ':at': now.toISOString(), ':ttl': rideExpiry(trip.startedAt),
      },
    } };
  }

  /** The school's day from its calendar; absent rather than wrong when it cannot be read. */
  private async today(schoolId: string, context: RequestContext): Promise<MyTripsResponseDto['today']> {
    try {
      const timeZone = await this.identityClient.getTenantTimezone(context);
      if (!timeZone) return undefined;
      const date = localIsoDate(timeZone);
      const { days } = await this.calendar.range(schoolId, { from: date, to: addDaysUTC(date, 60) }, context);
      const day = days.find((d) => d.date === date);
      if (!day) return undefined;
      if (day.isInstructionalDay) return { date, isSchoolDay: true };
      const next = days.find((d) => d.date > date && d.isInstructionalDay);
      return { date, isSchoolDay: false, ...(day.reason && { reason: day.reason }), ...(day.name && { name: day.name }), ...(next && { nextSchoolDate: next.date }) };
    } catch (error) {
      this.logger.warn({ action: 'transport.my_trips_day_unavailable', schoolId, error: (error as Error).message });
      return undefined;
    }
  }

  /** Left out while the switch is off, or when the school's day cannot be told. */
  private async plans(client: DynamoDBDocumentClient, schoolId: string, studentId: string, context: RequestContext): Promise<{ notRiding?: NotRidingEntryDto[]; otherCollector?: OtherCollectorEntryDto[] }> {
    const today = await this.planDay(context);
    if (!today) return {};
    const [notRiding, otherCollector] = await Promise.all([
      notRidingForStudent(this.dynamoDb, client, context.tenantId, schoolId, studentId, today),
      otherCollectorsForStudent(this.dynamoDb, client, this.collectors, schoolId, studentId, today, context),
    ]);
    const named = otherCollector.length
      && (await collectorNameReaders(this.dataScope, this.identityClient, this.dynamoDb, client, schoolId, [studentId], context)).has(studentId);
    return { notRiding, ...(named && { otherCollector }) };
  }

  private async planDay(context: RequestContext): Promise<string | null> {
    if (!(await academicFlagOn('acadTransportPlanChanges', context.tenantId))) return null;
    const timeZone = await this.identityClient.getTenantTimezone(context).catch(() => null);
    return timeZone ? localIsoDate(timeZone) : null;
  }

  /** Who the caller is on this trip: the driver who started it, the route's current aide (under `acadBusAides`), or nobody. */
  private async assertHandovers(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadTransportHandovers', context.tenantId))) {
      throw new NotFoundException({ code: 'TRANSPORT_HANDOVERS_DISABLED', message: 'Handovers are not turned on for this school', meta: {} });
    }
  }

  /** The running trip, or with handovers on one of today's or yesterday's trips that has already closed. */
  private async tripFor(
    client: DynamoDBDocumentClient, schoolId: string, routeId: string, tripId: string, handovers: boolean, now: Date, context: RequestContext,
  ): Promise<{ trip: LiveTrip; log: TripLog | null; running: boolean; endsAt: number }> {
    const live = await this.dynamoDb.getItem<LiveTrip>(client, context.tenantId, BusKeys.live(schoolId, routeId), true);
    const running = !!live && live.tripId === tripId && !tripDone(live, now);
    const log = handovers ? await this.tripLog(client, schoolId, tripId, context) : null;
    if (running) return { trip: live!, log, running, endsAt: Number.POSITIVE_INFINITY };
    if (!log || log.routeId !== routeId) throw tripEnded(routeId, tripId);
    const trip: LiveTrip = {
      tenantId: log.tenantId, entityKey: BusKeys.live(schoolId, routeId), entityType: 'TRANSPORT_LIVE', schoolId, routeId, tripId,
      direction: log.direction, driverStaffId: '', driverUserId: log.driverUserId, startedAt: log.startedAt, ttl: 0,
    };
    return { trip, log, running, endsAt: log.endedAt ? Date.parse(log.endedAt) : tripExpiry(log.startedAt) * 1000 };
  }

  private async tripLog(client: DynamoDBDocumentClient, schoolId: string, tripId: string, context: RequestContext): Promise<TripLog | null> {
    const today = Date.parse(`${await this.schoolToday(context)}T00:00:00Z`);
    // A week back, so the office can still put a missed record right.
    for (let back = 0; back < 7; back++) {
      const date = new Date(today - back * 86400000).toISOString().slice(0, 10);
      const log = await this.dynamoDb.getItem<TripLog>(client, context.tenantId, BusKeys.log(schoolId, date, tripId), true);
      if (log) return log;
    }
    return null;
  }

  private async logEnd(client: DynamoDBDocumentClient, trip: LiveTrip, endedBy: TripEndedBy, now: Date, context: RequestContext): Promise<TransactItem[]> {
    if (!(await academicFlagOn('acadTransportHandovers', context.tenantId))) return [];
    const log = await this.tripLog(client, trip.schoolId, trip.tripId, context);
    return log ? [{ Update: {
      TableName: this.table(), Key: this.key(context, log.entityKey),
      UpdateExpression: 'SET endedAt = :at, endedBy = :by', ExpressionAttributeValues: { ':at': now.toISOString(), ':by': endedBy },
    } }] : [];
  }

  /** The child's trips of the school day, kept visible after each one ends. */
  private async ridesToday(client: DynamoDBDocumentClient, schoolId: string, route: TransportRoute, studentId: string, names: boolean, context: RequestContext): Promise<NonNullable<StudentBusView['today']>> {
    const logs = (await this.every<TripLog>(client, BusKeys.logPrefix(schoolId, await this.schoolToday(context)), context))
      .filter((l) => l.routeId === route.routeId)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const rows = await Promise.all(logs.map(async (l) => {
      const ride = await this.dynamoDb.getItem<Ride>(client, context.tenantId, BusKeys.ride(schoolId, l.tripId, studentId), true);
      return ride ? { tripId: l.tripId, direction: l.direction, ...(l.endedAt && { endedAt: l.endedAt }), ...rideView(ride, route.stops, names) } : null;
    }));
    return rows.flatMap((r) => r ?? []);
  }

  private async lastEmptyCheck(client: DynamoDBDocumentClient, schoolId: string, routeId: string, context: RequestContext): Promise<{ checkedAt: string; byFirstName?: string } | undefined> {
    const row = await this.dynamoDb.getItem<{ checkedAt: string; checkedByUserId: string }>(client, context.tenantId, BusKeys.lastCheck(schoolId, routeId), true);
    if (!row) return undefined;
    const byFirstName = firstNameOf(await this.identityClient.getUserDisplayName(row.checkedByUserId, context));
    return { checkedAt: row.checkedAt, ...(byFirstName && { byFirstName }) };
  }

  /** The route's aide, else its bus's. */
  private async routeAide(client: DynamoDBDocumentClient, trip: Pick<LiveTrip, 'schoolId' | 'routeId'>, context: RequestContext): Promise<string | undefined> {
    if (!(await academicFlagOn('acadBusAides', context.tenantId))) return undefined;
    const route = await this.dynamoDb.getItem<TransportRoute>(client, context.tenantId, TransportKeys.route(trip.schoolId, trip.routeId), true);
    if (!route || route.aideStaffId || !route.vehicleId) return route?.aideStaffId;
    return (await this.dynamoDb.getItem<TransportVehicle>(client, context.tenantId, TransportKeys.vehicle(trip.schoolId, route.vehicleId), true))?.aideStaffId;
  }

  private async crewOfTrip(client: DynamoDBDocumentClient, trip: Pick<LiveTrip, 'schoolId' | 'routeId' | 'driverUserId'>, aidesOn: boolean, context: RequestContext): Promise<Crew | null> {
    if (trip.driverUserId === context.userId) return 'driver';
    if (!aidesOn) return null;
    const aide = await this.routeAide(client, trip, context);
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
    return !student || userRecordBlocked(student, context.userId) || !!student.guardians?.some((g) => g.userId === context.userId && g.contactRestricted);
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

  private async schoolToday(context: RequestContext): Promise<string> {
    return localIsoDate(await this.identityClient.getTenantTimezone(context).catch(() => null));
  }

  /** The school's transport phone, else the school's own; only ever sent to the trip's driver. */
  private async helpPhone(client: DynamoDBDocumentClient, schoolId: string, context: RequestContext): Promise<string | undefined> {
    const settings = await this.dynamoDb.getItem<TransportSettings>(client, context.tenantId, TripEventKeys.settings(schoolId), true);
    if (settings?.transportPhone) return settings.transportPhone;
    const school = await this.identityClient.getSchool(schoolId, context).catch(() => null);
    return school?.phone || school?.contactInfo?.primaryPhone || undefined;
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

/** Someone walked the bus after the last child got on, and no one is still on it. */
function checkedEmpty(checkedAt: string | undefined, rides: readonly Ride[]): boolean {
  return !!checkedAt && !onBoard(rides).length && rides.every((r) => !r.boardedAt || r.boardedAt <= checkedAt);
}

/** Riders who got on and have not been handed over. */
function onBoard(rides: readonly Ride[]): Ride[] {
  return rides.filter((r) => (r.boardedAt || r.staysOnBusAt) && !r.droppedAt);
}

function tripEnded(routeId: string, tripId: string): ConflictException {
  return new ConflictException({ code: 'TRANSPORT_TRIP_ENDED', message: 'This trip has ended; stop sending its location', meta: { routeId, tripId } });
}

/** A stand-in must exist, be in service and seat every rider of the route. */
function seatsFor(vehicle: TransportVehicle | null, route: TransportRoute): void {
  if (!vehicle || !vehicle.isActive) {
    throw new ConflictException({ code: 'TRANSPORT_STANDIN_VEHICLE_GONE', message: 'The stand-in bus is no longer in service', meta: { routeId: route.routeId } });
  }
  if (vehicle.seats < route.riderCount) {
    throw new ConflictException({ code: 'TRANSPORT_STANDIN_TOO_SMALL', message: `The stand-in bus seats ${vehicle.seats}; the route has ${route.riderCount} riders`, meta: { seats: vehicle.seats, riders: route.riderCount } });
  }
}

/** `events` adds the trip-event fields (#2435); `help` only for the driver and school-wide staff. */
function view(t: LiveTrip, now: Date, opts: { events: boolean; help: boolean } = { events: false, help: false }): TripView {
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
    ...(t.emptyCheckedAt && { emptyCheckedAt: t.emptyCheckedAt }),
    ...(opts.events && {
      ...(t.delayAt && t.delayMinutes !== undefined && { delay: { minutes: t.delayMinutes, ...(t.delayReason && { reason: t.delayReason }), at: t.delayAt } }),
      ...(opts.help && t.helpAt && { help: { at: t.helpAt } }),
      standIn: t.standIn ? { ...t.standIn } : null,
    }),
  };
}

/** What a person looks for at the kerb. */
function busLook(v: TransportVehicle): { busColour?: string; plate?: string } {
  return { ...(v.busColour && { busColour: v.busColour }), ...(v.registrationNumber && { plate: v.registrationNumber }) };
}

/** The epoch second DynamoDB TTL removes a trip's row at, once it closes by `closeBy`. */
function closeTtl(closeBy: string): number {
  return Math.ceil(Date.parse(closeBy) / 1000);
}

/**
 * #2436 — every stop of the route in the order this trip passes it, with the
 * times it was reached and left and when it is due; the next stop is the first
 * after the furthest one passed. The distance to it is worked out from the
 * latest fix and never stored.
 */
function tripStops(
  t: LiveTrip, row: TripStopTimes | undefined | null, learned: readonly LearnedStopTime[], routeStops: readonly RouteStop[], position: TripView['position'],
): Pick<TripView, 'stops' | 'nextStopId' | 'distanceToNextM'> {
  const ordered = stopsInTripOrder(routeStops, t.direction);
  const stops = ordered.map((s) => ({
    stopId: s.stopId,
    ...(row?.reached?.[s.stopId] && { reachedAt: row.reached[s.stopId] }),
    ...(row?.left?.[s.stopId] && { leftAt: row.left[s.stopId] }),
    expectedAt: expectedAt(t.startedAt, learned, s.stopId),
  }));
  let passed = -1;
  stops.forEach((s, i) => { if (s.reachedAt || s.leftAt) passed = i; });
  const next = ordered[passed + 1];
  const distance = next && position && next.latitude !== undefined && next.longitude !== undefined
    ? haversineMetres(position, { latitude: next.latitude, longitude: next.longitude })
    : undefined;
  return { stops, nextStopId: next?.stopId ?? null, ...(distance !== undefined && { distanceToNextM: distance }) };
}

/** One request's stop writes on a trip: the stop row is made once, the learned times read once. */
class StopWriter {
  private ready = false;
  private learned?: LearnedStopTime[];

  constructor(
    private readonly bus: BusTrackingService,
    private readonly client: DynamoDBDocumentClient,
    private readonly trip: LiveTrip,
    private readonly context: RequestContext,
  ) {}

  async record(stopId: string, kind: 'reached' | 'left', at: string): Promise<'recorded' | 'kept'> {
    if (!this.ready) {
      await this.bus.ensureStopsRow(this.client, this.trip, this.context);
      this.ready = true;
    }
    const result = await this.bus.writeStopTime(this.client, this.trip, stopId, kind, at, this.context);
    if (result === 'recorded') {
      this.learned ??= await this.bus.learned(this.client, this.context, this.trip.schoolId, this.trip.routeId, this.trip.direction, this.trip.tripId);
      if (finalStop(this.learned)?.stopId === stopId) {
        await this.bus.closeSooner(this.client, this.trip, closeByFor(this.trip.startedAt, this.learned, at), this.context);
      }
    }
    return result;
  }
}

function crewRoleOf(route: TransportRoute, vehicle: TransportVehicle | null, staffId: string): Crew | null {
  if ((route.driverStaffId ?? vehicle?.driverStaffId) === staffId) return 'driver';
  if ((route.aideStaffId ?? vehicle?.aideStaffId) === staffId) return 'aide';
  return null;
}

function crewNames(names: Map<string, string>, driverStaffId?: string, aideStaffId?: string): { driverFirstName?: string; aideFirstName?: string } {
  const driverFirstName = firstNameOf(driverStaffId ? names.get(driverStaffId) : undefined);
  const aideFirstName = firstNameOf(aideStaffId ? names.get(aideStaffId) : undefined);
  return { ...(driverFirstName && { driverFirstName }), ...(aideFirstName && { aideFirstName }) };
}

function fullName(s: Pick<Student, 'firstName' | 'middleName' | 'lastName'>): string {
  return [s.firstName, s.middleName, s.lastName].map((p) => p?.trim()).filter(Boolean).join(' ');
}
