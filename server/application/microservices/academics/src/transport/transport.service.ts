import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import { FinanceFeeReader } from './finance-fee-reader';
import { TransportFeesService, type TransportFeePeriod } from './transport-fees.service';
import { dayBefore } from '../residential/residential-fees.service';
import { TransportKeys, anyConditionFailed, checkStops, failedAt, normaliseRegistration } from './transport-rules';
import { tripEventsOn } from './trip-events-gate';
import { BUS_TRIP_DIRECTIONS } from '@aibrains/shared-types';
import type { AssignTransportDto, BusTripDirection, CreateRouteDto, CreateVehicleDto, NotRidingEntryDto, OtherCollectorEntryDto, RouteStop, TransportRidersQueryDto, UpdateRouteDto, UpdateVehicleDto } from '@aibrains/shared-types';
import { collectorNameReaders, notRidingOnRoute, otherCollectorsOnRoute } from './plan-changes.service';
import { CollectorsService } from '../collectors/collectors.service';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

interface Stamp { createdAt: string; createdBy: string; updatedAt: string; updatedBy: string; version: number }
interface Row extends Stamp { tenantId: string; entityKey: string; entityType: string; schoolId: string }

export interface TransportVehicle extends Row {
  entityType: 'TRANSPORT_VEHICLE';
  vehicleId: string;
  registrationNumber: string;
  label: string;
  seats: number;
  driverStaffId?: string;
  busColour?: string;
  aideStaffId?: string;
  isActive: boolean;
}

export interface TransportRoute extends Row {
  entityType: 'TRANSPORT_ROUTE';
  routeId: string;
  name: string;
  stops: RouteStop[];
  vehicleId?: string;
  driverStaffId?: string;
  aideStaffId?: string;
  feeStructureId?: string;
  riderCount: number;
  /**
   * #2437: everyone assigned, by direction and by direction and weekday (0 Sunday), kept once
   * acadTransportRiderDays has written them. A route without them has every rider on both directions every day.
   */
  ridersByDirection?: Record<BusTripDirection, number>;
  ridersByDay?: Record<BusTripDirection, number[]>;
  isActive: boolean;
}

export interface TransportAssignment extends Row {
  entityType: 'TRANSPORT_ASSIGN';
  studentId: string;
  routeId: string;
  pickupStopId: string;
  dropStopId: string;
  startsOn: string;
  /** #2437: absent means both directions. */
  directions?: BusTripDirection[];
  /** #2437: 0 Sunday to 6 Saturday; absent means every day. */
  days?: number[];
  /** The open fee period this assignment is billed under, when its route's fee is on (acadTransportFees). */
  fee?: { periodId: string; feeStructureId: string; from: string };
  mayWalkHome?: boolean;
}

/** #2437: which directions and weekdays a rider rides. */
interface RiderPlan { directions?: BusTripDirection[]; days?: number[]; mayWalkHome?: boolean }

export interface TransportRider extends RiderPlan { studentId: string; routeId: string; pickupStopId: string; dropStopId: string; startsOn: string }

const PAGE = 500;

/**
 * #1935 (C4.2, slice 1) — a school's transport records: vehicles, routes with
 * ordered stops, each student's current route and stops, the route roster,
 * and the finance fee structure that charges a route. Nothing here tracks a
 * position (GPS waits on the privacy review, C4.8). Everything is refused
 * until `acadTransport` is on for the tenant. A route never has more riders
 * than its vehicle's seats: the count is raised under that condition.
 */
@Injectable()
export class TransportService {
  private readonly logger = new Logger(TransportService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly identityClient: IdentityClientService,
    private readonly financeFees: FinanceFeeReader,
    private readonly fees: TransportFeesService,
    private readonly collectors: CollectorsService,
  ) {}

  // ── vehicles ────────────────────────────────────────────────────────────

  async vehicles(schoolId: string, context: RequestContext): Promise<{ items: TransportVehicle[] }> {
    const client = await this.open(context);
    const items = await this.every<TransportVehicle>(client, context, TransportKeys.vehiclePrefix(schoolId));
    return { items: items.sort((a, b) => a.label.localeCompare(b.label)) };
  }

  async createVehicle(body: CreateVehicleDto, context: RequestContext): Promise<TransportVehicle> {
    const client = await this.open(context);
    const { schoolId } = body;
    const registrationNumber = this.registrationOf(body.registrationNumber);
    if (body.busColour !== undefined) await tripEventsOn(context);
    if (body.driverStaffId) await this.staffExists(schoolId, body.driverStaffId, context);
    await this.aideOk(schoolId, body.aideStaffId, context);
    const vehicleId = randomUUID();
    const row: TransportVehicle = {
      tenantId: context.tenantId, entityKey: TransportKeys.vehicle(schoolId, vehicleId), entityType: 'TRANSPORT_VEHICLE', schoolId, vehicleId,
      registrationNumber, label: body.label, seats: body.seats, ...(body.driverStaffId && { driverStaffId: body.driverStaffId }),
      ...(body.aideStaffId && { aideStaffId: body.aideStaffId }), ...(body.busColour && { busColour: body.busColour }), isActive: true, ...this.stamp(context),
    };
    try {
      await this.audit.commit(client, context, [
        { Put: { TableName: this.table(), Item: { tenantId: context.tenantId, entityKey: TransportKeys.registration(schoolId, registrationNumber), entityType: 'TRANSPORT_REG', schoolId, vehicleId }, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        { Put: { TableName: this.table(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      ], [{ schoolId, action: 'transport.vehicle_created', target: { type: 'transport_vehicle', id: vehicleId }, after: { registrationNumber, seats: row.seats } }]);
    } catch (error) {
      if (failedAt(error, 0)) throw new ConflictException({ code: 'TRANSPORT_REGISTRATION_TAKEN', message: 'Another vehicle at this school has this registration number', meta: { registrationNumber } });
      throw error;
    }
    return row;
  }

  /** Fewer seats than a route on this vehicle already carries is refused; so is retiring a vehicle a route still uses. */
  async updateVehicle(schoolId: string, vehicleId: string, body: UpdateVehicleDto, context: RequestContext): Promise<TransportVehicle> {
    const client = await this.open(context);
    const current = await this.loadVehicle(client, schoolId, vehicleId, context);
    const { version, driverStaffId, aideStaffId, busColour, ...changes } = body;
    if (busColour !== undefined) await tripEventsOn(context);
    if (driverStaffId) await this.staffExists(schoolId, driverStaffId, context);
    await this.aideOk(schoolId, aideStaffId, context);
    if (changes.seats !== undefined || changes.isActive === false) {
      const using = (await this.every<TransportRoute>(client, context, TransportKeys.routePrefix(schoolId))).filter((r) => r.isActive && r.vehicleId === vehicleId);
      if (changes.isActive === false && using.length) {
        throw new ConflictException({ code: 'TRANSPORT_VEHICLE_IN_USE', message: 'A route still uses this vehicle', meta: { routeIds: using.map((r) => r.routeId) } });
      }
      const fullest = Math.max(0, ...using.map(seatsTaken));
      if (changes.seats !== undefined && changes.seats < fullest) {
        throw new ConflictException({ code: 'TRANSPORT_SEATS_BELOW_RIDERS', message: `A route on this vehicle has ${fullest} riders`, meta: { riders: fullest } });
      }
    }
    const next: TransportVehicle = { ...current, ...(changes as Partial<TransportVehicle>), updatedAt: new Date().toISOString(), updatedBy: context.userId, version: version + 1 };
    if (driverStaffId === null) delete next.driverStaffId;
    else if (driverStaffId) next.driverStaffId = driverStaffId;
    if (busColour === null) delete next.busColour;
    else if (busColour) next.busColour = busColour;
    if (aideStaffId === null) delete next.aideStaffId;
    else if (aideStaffId) next.aideStaffId = aideStaffId;
    await this.versionedPut(client, context, next, version, 'TRANSPORT_VEHICLE_CHANGED', { schoolId, action: 'transport.vehicle_updated', target: { type: 'transport_vehicle', id: vehicleId }, before: pick(current, Object.keys(body)), after: { ...body } });
    return next;
  }

  // ── routes ──────────────────────────────────────────────────────────────

  async routes(schoolId: string, context: RequestContext): Promise<{ items: TransportRoute[] }> {
    const client = await this.open(context);
    const [items, days] = await Promise.all([this.every<TransportRoute>(client, context, TransportKeys.routePrefix(schoolId)), this.riderDaysOn(context)]);
    return { items: items.sort((a, b) => a.name.localeCompare(b.name)).map((r) => withCounts(r, days)) };
  }

  async route(schoolId: string, routeId: string, context: RequestContext): Promise<TransportRoute> {
    const client = await this.open(context);
    const [route, days] = await Promise.all([this.loadRoute(client, schoolId, routeId, context), this.riderDaysOn(context)]);
    return withCounts(route, days);
  }

  async createRoute(body: CreateRouteDto, context: RequestContext): Promise<TransportRoute> {
    const client = await this.open(context);
    const { schoolId } = body;
    this.stopsOk(body.stops as RouteStop[]);
    await this.links(client, schoolId, body, context);
    await this.aideOk(schoolId, body.aideStaffId, context);
    const routeId = randomUUID();
    const row: TransportRoute = {
      tenantId: context.tenantId, entityKey: TransportKeys.route(schoolId, routeId), entityType: 'TRANSPORT_ROUTE', schoolId, routeId,
      name: body.name, stops: body.stops as RouteStop[],
      ...(body.vehicleId && { vehicleId: body.vehicleId }), ...(body.driverStaffId && { driverStaffId: body.driverStaffId }), ...(body.feeStructureId && { feeStructureId: body.feeStructureId }),
      ...(body.aideStaffId && { aideStaffId: body.aideStaffId }),
      riderCount: 0, isActive: true, ...this.stamp(context),
    };
    await this.audit.commit(client, context, [{ Put: { TableName: this.table(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } }],
      [{ schoolId, action: 'transport.route_created', target: { type: 'transport_route', id: routeId }, after: { name: row.name, stops: row.stops.length, vehicleId: row.vehicleId, feeStructureId: row.feeStructureId } }]);
    return row;
  }

  /**
   * A stop riders use cannot be removed, a smaller vehicle than the riders is
   * refused, and a route with riders cannot be retired. The write is
   * conditioned on the version and on `riderCount` being what was checked.
   */
  async updateRoute(schoolId: string, routeId: string, body: UpdateRouteDto, context: RequestContext): Promise<TransportRoute> {
    const client = await this.open(context);
    const current = await this.loadRoute(client, schoolId, routeId, context);
    const { version, vehicleId, driverStaffId, aideStaffId, feeStructureId, ...changes } = body;
    if (changes.stops) {
      this.stopsOk(changes.stops as RouteStop[]);
      const kept = new Set(changes.stops.map((s) => s.stopId));
      const riders = await this.roster(client, schoolId, routeId, context);
      const orphaned = [...new Set(riders.flatMap((r) => [r.pickupStopId, r.dropStopId]).filter((id) => !kept.has(id)))];
      if (orphaned.length) throw new ConflictException({ code: 'TRANSPORT_STOP_IN_USE', message: 'Riders still use a stop this change removes', meta: { stopIds: orphaned } });
    }
    if (changes.isActive === false && current.riderCount > 0) {
      throw new ConflictException({ code: 'TRANSPORT_ROUTE_HAS_RIDERS', message: `This route has ${current.riderCount} riders; move or end them first`, meta: { riders: current.riderCount } });
    }
    await this.links(client, schoolId, { vehicleId: vehicleId ?? undefined, driverStaffId: driverStaffId ?? undefined, feeStructureId: feeStructureId ?? undefined }, context, seatsTaken(current));
    await this.aideOk(schoolId, aideStaffId, context);
    const next: TransportRoute = { ...current, ...(changes as Partial<TransportRoute>), updatedAt: new Date().toISOString(), updatedBy: context.userId, version: version + 1 };
    for (const [field, value] of [['vehicleId', vehicleId], ['driverStaffId', driverStaffId], ['aideStaffId', aideStaffId], ['feeStructureId', feeStructureId]] as const) {
      if (value === null) delete next[field];
      else if (value) next[field] = value;
    }
    await this.versionedPut(client, context, next, version, 'TRANSPORT_ROUTE_CHANGED',
      { schoolId, action: 'transport.route_updated', target: { type: 'transport_route', id: routeId }, before: pick(current, Object.keys(body)), after: { ...body } },
      { names: { '#riders': 'riderCount' }, values: { ':riders': current.riderCount }, condition: '#riders = :riders' });
    return next;
  }

  /** The route's riders, ordered by pickup stop then student; a teacher sees only their own students. */
  async riders(schoolId: string, routeId: string, context: RequestContext, query: Omit<TransportRidersQueryDto, 'schoolId'> = {}): Promise<{ route: TransportRoute; items: Array<TransportRider & { notRiding?: NotRidingEntryDto[]; otherCollector?: OtherCollectorEntryDto[] }> }> {
    const client = await this.open(context);
    const days = await this.riderDaysOn(context);
    if ((query.direction || query.date) && !days) throw riderDaysDisabled();
    const [route, riders, visible, notRiding, otherCollector] = await Promise.all([
      this.loadRoute(client, schoolId, routeId, context),
      this.roster(client, schoolId, routeId, context),
      this.visibleStudents(schoolId, context),
      this.notRidingOn(client, schoolId, routeId, context, query.date),
      this.otherCollectorsOn(client, schoolId, routeId, context, query.date),
    ]);
    const named = otherCollector?.size
      ? await collectorNameReaders(this.dataScope, this.identityClient, this.dynamoDb, client, schoolId, [...otherCollector.keys()], context)
      : new Set<string>();
    const order = new Map(route.stops.map((s, i) => [s.stopId, i]));
    const weekday = query.date ? new Date(`${query.date}T00:00:00Z`).getUTCDay() : undefined;
    return {
      route: withCounts(route, days),
      items: riders.filter((r) => visible(r.studentId)
        && (!query.direction || !r.directions || r.directions.includes(query.direction))
        && (weekday === undefined || !r.days || r.days.includes(weekday)))
        .sort((a, b) => (order.get(a.pickupStopId) ?? 999) - (order.get(b.pickupStopId) ?? 999) || a.studentId.localeCompare(b.studentId))
        .map((r) => ({
          ...r,
          ...(notRiding && { notRiding: notRiding.get(r.studentId) ?? [] }),
          ...(named.has(r.studentId) && otherCollector?.has(r.studentId) && { otherCollector: otherCollector.get(r.studentId) }),
        })),
    };
  }

  /**
   * #2432 — the not-riding trips on the route on `date`, or on the school's today when none is given;
   * left out while the switch is off, or when today is asked for and the school's day cannot be told.
   */
  private async notRidingOn(client: DynamoDBDocumentClient, schoolId: string, routeId: string, context: RequestContext, date?: string): Promise<Map<string, NotRidingEntryDto[]> | null> {
    if (!(await academicFlagOn('acadTransportPlanChanges', context.tenantId))) return null;
    let day = date;
    if (!day) {
      const timeZone = await this.identityClient.getTenantTimezone(context).catch(() => null);
      if (!timeZone) return null;
      day = localIsoDate(timeZone);
    }
    return notRidingOnRoute(this.dynamoDb, client, context.tenantId, schoolId, routeId, day);
  }

  /** #2432 — who else collects a rider on `date`, or today; off and without a day as for not-riding. */
  private async otherCollectorsOn(client: DynamoDBDocumentClient, schoolId: string, routeId: string, context: RequestContext, date?: string): Promise<Map<string, OtherCollectorEntryDto[]> | null> {
    if (!(await academicFlagOn('acadTransportPlanChanges', context.tenantId))) return null;
    let day = date;
    if (!day) {
      const timeZone = await this.identityClient.getTenantTimezone(context).catch(() => null);
      if (!timeZone) return null;
      day = localIsoDate(timeZone);
    }
    return otherCollectorsOnRoute(this.dynamoDb, client, this.collectors, schoolId, routeId, day, context);
  }

  // ── assignments ─────────────────────────────────────────────────────────

  async assignment(schoolId: string, studentId: string, context: RequestContext): Promise<(TransportAssignment & { feeSync?: 'pending' | 'done' }) | null> {
    await this.studentInScope(schoolId, studentId, context);
    const client = await this.open(context);
    const row = await this.dynamoDb.getItem<TransportAssignment>(client, context.tenantId, TransportKeys.assignment(schoolId, studentId), true);
    const periods = await this.pushFees(client, context, schoolId, studentId);
    return row && withFeeSync(row, periods);
  }

  /**
   * Puts a student on a route at its stops, or moves them. Moving off another
   * route lowers that route's count in the same write; joining raises the new
   * route's count only while it is under the vehicle's seats.
   */
  async assign(studentId: string, body: AssignTransportDto, context: RequestContext): Promise<TransportAssignment & { feeSync?: 'pending' | 'done' }> {
    const { schoolId, routeId, pickupStopId } = body;
    const dropStopId = body.dropStopId ?? pickupStopId;
    await this.studentInScope(schoolId, studentId, context);
    const client = await this.open(context);
    const daysOn = await this.riderDaysOn(context);
    if ((body.directions || body.days) && !daysOn) throw riderDaysDisabled();
    const [route, current, today] = await Promise.all([
      this.loadRoute(client, schoolId, routeId, context),
      this.dynamoDb.getItem<TransportAssignment>(client, context.tenantId, TransportKeys.assignment(schoolId, studentId), true),
      this.today(context),
    ]);
    if (!route.isActive) throw new ConflictException({ code: 'TRANSPORT_ROUTE_RETIRED', message: 'This route is retired', meta: { routeId } });
    const stopIds = new Set(route.stops.map((s) => s.stopId));
    for (const id of [pickupStopId, dropStopId]) {
      if (!stopIds.has(id)) throw new BadRequestException({ code: 'TRANSPORT_STOP_NOT_ON_ROUTE', message: `Stop ${id} is not on this route`, meta: { stopId: id, routeId } });
    }
    const startsOn = body.startsOn ?? today;
    const seats = route.vehicleId ? (await this.loadVehicle(client, schoolId, route.vehicleId, context)).seats : undefined;
    const joining = current?.routeId !== routeId;
    // With the switch off a full replace keeps the rider's stored directions and days.
    const directions = daysOn ? (body.directions?.length === 1 ? [...body.directions] : undefined) : current?.directions;
    const days = daysOn ? (body.days && body.days.length < 7 ? [...body.days].sort((a, b) => a - b) : undefined) : current?.days;
    const mayWalkHome = body.mayWalkHome ?? current?.mayWalkHome;
    const plan: RiderPlan = { ...(directions && { directions }), ...(days && { days }), ...(mayWalkHome !== undefined && { mayWalkHome }) };
    const billing = await this.billing(client, schoolId, studentId, route, current, joining, startsOn, context);
    const row: TransportAssignment = {
      tenantId: context.tenantId, entityKey: TransportKeys.assignment(schoolId, studentId), entityType: 'TRANSPORT_ASSIGN', schoolId, studentId,
      routeId, pickupStopId, dropStopId, startsOn, ...plan, ...(billing.fee && { fee: billing.fee }),
      ...(current ? { createdAt: current.createdAt, createdBy: current.createdBy, updatedAt: new Date().toISOString(), updatedBy: context.userId, version: current.version + 1 } : this.stamp(context)),
    };
    const rider: TransportRider & { tenantId: string; entityKey: string; entityType: string; schoolId: string } = {
      tenantId: context.tenantId, entityKey: TransportKeys.rider(schoolId, routeId, studentId), entityType: 'TRANSPORT_RIDER', schoolId, studentId, routeId, pickupStopId, dropStopId, startsOn, ...plan,
    };
    const items: TransactItem[] = [
      { Put: current
        ? { TableName: this.table(), Item: row, ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': current.version } }
        : { TableName: this.table(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      { Put: { TableName: this.table(), Item: rider } },
    ];
    const byWay = daysOn || route.ridersByDirection !== undefined;
    let routeAt = -1;
    if (joining) {
      routeAt = items.push(byWay ? this.countItem(context, route, plan, undefined, seats) : { Update: {
        TableName: this.table(), Key: this.key(context, route.entityKey),
        UpdateExpression: 'ADD riderCount :one',
        ConditionExpression: seats === undefined ? 'isActive = :yes' : 'isActive = :yes AND riderCount < :seats',
        ExpressionAttributeValues: { ':one': 1, ':yes': true, ...(seats !== undefined && { ':seats': seats }) },
      } }) - 1;
      if (current) items.push(...(await this.leaveItems(client, context, schoolId, current)));
    } else if (byWay && current && !samePlan(current, plan)) {
      routeAt = items.push(this.countItem(context, route, plan, current, seats)) - 1;
    }
    const studentAt = items.push(this.studentRouteItem(context, studentId, routeId)) - 1;
    items.push(...billing.items);
    try {
      await this.audit.commit(client, context, items, [{
        schoolId, action: current ? (joining ? 'transport.rider_moved' : 'transport.rider_stops_changed') : 'transport.rider_assigned',
        target: { type: 'transport_assignment', id: studentId },
        ...(current && { before: { routeId: current.routeId, pickupStopId: current.pickupStopId, dropStopId: current.dropStopId } }),
        after: { routeId, pickupStopId, dropStopId, startsOn, ...plan, ...(billing.fee && { feeStructureId: billing.fee.feeStructureId }) },
      }]);
    } catch (error) {
      if (failedAt(error, 0)) throw new ConflictException({ code: 'TRANSPORT_ASSIGNMENT_CHANGED', message: 'This student\'s transport changed meanwhile; read it again and retry', meta: { studentId } });
      if (routeAt >= 0 && failedAt(error, routeAt)) throw new ConflictException({ code: 'TRANSPORT_ROUTE_FULL', message: seats === undefined ? 'This route is retired' : `This route's vehicle has ${seats} seats and they are taken`, meta: { routeId, seats } });
      if (failedAt(error, studentAt)) throw this.studentGone(studentId);
      if (anyConditionFailed(error)) throw this.assignmentChanged(studentId);
      throw error;
    }
    return withFeeSync(row, await this.pushFees(client, context, schoolId, studentId));
  }

  async unassign(schoolId: string, studentId: string, context: RequestContext): Promise<void> {
    await this.studentInScope(schoolId, studentId, context);
    const client = await this.open(context);
    const current = await this.dynamoDb.getItem<TransportAssignment>(client, context.tenantId, TransportKeys.assignment(schoolId, studentId), true);
    if (!current) throw new NotFoundException({ code: 'TRANSPORT_ASSIGNMENT_NOT_FOUND', message: 'This student has no transport', meta: { studentId } });
    const items: TransactItem[] = [
      { Delete: { TableName: this.table(), Key: this.key(context, current.entityKey), ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': current.version } } },
      ...(await this.leaveItems(client, context, schoolId, current)),
    ];
    const studentAt = items.push(this.studentRouteItem(context, studentId, null)) - 1;
    if (current.fee) items.push(this.closePeriod(context, schoolId, studentId, current.fee.periodId, lastBilledDay(current.fee.from, await this.today(context))));
    try {
      await this.audit.commit(client, context, items, [{ schoolId, action: 'transport.rider_removed', target: { type: 'transport_assignment', id: studentId }, before: { routeId: current.routeId, pickupStopId: current.pickupStopId, dropStopId: current.dropStopId } }]);
    } catch (error) {
      if (failedAt(error, 0)) throw new ConflictException({ code: 'TRANSPORT_ASSIGNMENT_CHANGED', message: 'This student\'s transport changed meanwhile; read it again and retry', meta: { studentId } });
      if (failedAt(error, studentAt)) throw this.studentGone(studentId);
      if (anyConditionFailed(error)) throw this.assignmentChanged(studentId);
      throw error;
    }
    await this.pushFees(client, context, schoolId, studentId);
  }

  // ── transport fee periods (acadTransportFees) ─────────────────────────

  /**
   * The fee writes of one assignment. A move keeps the open period when the new
   * route has the same fee; otherwise the old period closes the day before the
   * new start (which must be after the period began) and the new route's fee,
   * confirmed by finance as an active opt-in transport fee, opens one. Closing
   * never needs the flag, so turning it off cannot leave a student billed.
   */
  private async billing(
    client: DynamoDBDocumentClient, schoolId: string, studentId: string, route: TransportRoute, current: TransportAssignment | null, joining: boolean, startsOn: string, context: RequestContext,
  ): Promise<{ items: TransactItem[]; fee?: TransportAssignment['fee'] }> {
    if (!joining) return { items: [], ...(current?.fee && { fee: current.fee }) };
    const wanted = route.feeStructureId && (await academicFlagOn('acadTransportFees', context.tenantId)) ? route.feeStructureId : undefined;
    if (current?.fee && current.fee.feeStructureId === wanted) return { items: [], fee: current.fee };
    const items: TransactItem[] = [];
    if (current?.fee) {
      if (startsOn <= current.fee.from) {
        throw new ConflictException({
          code: 'TRANSPORT_FEE_PERIOD_STARTED', message: `The current fee period began on ${current.fee.from}; the change must start after it`,
          meta: { studentId, periodFrom: current.fee.from },
        });
      }
      items.push(this.closePeriod(context, schoolId, studentId, current.fee.periodId, dayBefore(startsOn)));
    }
    if (!wanted) return { items };
    await this.fees.check(schoolId, wanted, context);
    const reopened = current ? undefined : await this.reopenable(client, schoolId, studentId, wanted, startsOn, context);
    if (reopened) {
      const from = startsOn < reopened.from ? startsOn : reopened.from;
      items.push({ Update: {
        TableName: this.table(), Key: this.key(context, reopened.entityKey),
        UpdateExpression: 'SET #sync = :pending, routeId = :route, #from = :from, updatedAt = :now REMOVE #to',
        ConditionExpression: 'attribute_exists(entityKey)',
        ExpressionAttributeNames: { '#to': 'to', '#sync': 'sync', '#from': 'from' },
        ExpressionAttributeValues: { ':pending': 'pending', ':route': route.routeId, ':from': from, ':now': new Date().toISOString() },
      } });
      return { items, fee: { periodId: reopened.periodId, feeStructureId: wanted, from } };
    }
    const now = new Date().toISOString();
    const periodId = randomUUID();
    const period: Row & TransportFeePeriod & { entityType: 'TRANSPORT_FEE' } = {
      ...this.stamp(context), tenantId: context.tenantId, entityKey: TransportKeys.feePeriod(schoolId, studentId, periodId), entityType: 'TRANSPORT_FEE', schoolId,
      periodId, studentId, routeId: route.routeId, feeStructureId: wanted, from: startsOn, sync: 'pending', updatedAt: now,
    };
    items.push({ Put: { TableName: this.table(), Item: period, ConditionExpression: 'attribute_not_exists(entityKey)' } });
    return { items, fee: { periodId, feeStructureId: wanted, from: startsOn } };
  }

  /**
   * Taking a student off and putting them back on the same fee must not make
   * a second period that starts where the closed one started: the closed
   * period that ended the day before the new start (or later) is reopened.
   */
  private async reopenable(client: DynamoDBDocumentClient, schoolId: string, studentId: string, feeStructureId: string, startsOn: string, context: RequestContext) {
    const rows = await this.every<TransportFeePeriod & { entityKey: string }>(client, context, TransportKeys.feePrefix(schoolId, studentId));
    return rows
      .filter((r) => r.feeStructureId === feeStructureId && !!r.to && r.to >= dayBefore(startsOn))
      .sort((a, b) => b.from.localeCompare(a.from))[0];
  }

  private closePeriod(context: RequestContext, schoolId: string, studentId: string, periodId: string, to: string): TransactItem {
    return { Update: {
      TableName: this.table(), Key: this.key(context, TransportKeys.feePeriod(schoolId, studentId, periodId)),
      UpdateExpression: 'SET #to = :to, #sync = :pending, updatedAt = :now',
      ConditionExpression: 'attribute_exists(entityKey)',
      ExpressionAttributeNames: { '#to': 'to', '#sync': 'sync' },
      ExpressionAttributeValues: { ':to': to, ':pending': 'pending', ':now': new Date().toISOString() },
    } };
  }

  /**
   * Sends the student's pending periods to finance and marks each sent one done,
   * unless it changed since it was read (then it stays pending for the next
   * send). Never throws: the assignment is already written.
   */
  private async pushFees(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, studentId: string): Promise<TransportFeePeriod[]> {
    try {
      const rows = await this.every<TransportFeePeriod & { entityKey: string }>(client, context, TransportKeys.feePrefix(schoolId, studentId));
      const pending = rows.filter((r) => r.sync === 'pending');
      if (!pending.length || !(await this.fees.send(schoolId, pending, context))) return rows;
      const done = new Set<string>();
      await Promise.all(pending.map(async (r) => {
        try {
          await this.dynamoDb.updateItem(client, context.tenantId, r.entityKey, 'SET #sync = :done', { ':done': 'done', ':was': r.updatedAt }, 'updatedAt = :was', { '#sync': 'sync' });
          done.add(r.periodId);
        } catch (e) {
          if ((e as { name?: string })?.name !== 'ConditionalCheckFailedException') throw e;
        }
      }));
      return rows.map((r) => (done.has(r.periodId) ? { ...r, sync: 'done' as const } : r));
    } catch (error) {
      this.logger.error({ action: 'transport.fee_push_failed', schoolId, message: (error as Error).message });
      return [];
    }
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  /**
   * The student record's transportRouteId follows the assignment in the same
   * write, so group rules (#1948) and the profile see the route the office
   * assigned. With transport on, the route id replaces any free-text value.
   */
  private studentRouteItem(context: RequestContext, studentId: string, routeId: string | null): TransactItem {
    return { Update: {
      TableName: this.table(), Key: this.key(context, EntityKeyBuilder.student(studentId)),
      UpdateExpression: routeId
        ? 'SET transportRouteId = :route, #version = if_not_exists(#version, :zero) + :inc'
        : 'SET #version = if_not_exists(#version, :zero) + :inc REMOVE transportRouteId',
      ConditionExpression: 'attribute_exists(entityKey)',
      ExpressionAttributeNames: { '#version': 'version' },
      ExpressionAttributeValues: { ':zero': 0, ':inc': 1, ...(routeId && { ':route': routeId }) },
    } };
  }

  /** The old route's count, read before the write, dropped to 0 meanwhile: retry reads it again. */
  private assignmentChanged(studentId: string): ConflictException {
    return new ConflictException({ code: 'TRANSPORT_ASSIGNMENT_CHANGED', message: 'This student\'s transport changed meanwhile; read it again and retry', meta: { studentId } });
  }

  private studentGone(studentId: string): NotFoundException {
    return new NotFoundException({ code: 'TRANSPORT_STUDENT_NOT_FOUND', message: 'No such student', meta: { studentId } });
  }

  /**
   * Leaving a route: the roster row goes and the count drops. The count is
   * lowered only when it is above 0, so inconsistent data never blocks a move.
   */
  private async leaveItems(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, from: TransportAssignment): Promise<TransactItem[]> {
    const old = await this.dynamoDb.getItem<TransportRoute>(client, context.tenantId, TransportKeys.route(schoolId, from.routeId), true);
    const byWay = old?.ridersByDirection !== undefined;
    return [
      { Delete: { TableName: this.table(), Key: this.key(context, TransportKeys.rider(schoolId, from.routeId, from.studentId)) } },
      ...((old?.riderCount ?? 0) > 0 && byWay ? [this.countItem(context, old!, undefined, from)] : []),
      ...((old?.riderCount ?? 0) > 0 && !byWay ? [{ Update: {
        TableName: this.table(), Key: this.key(context, old!.entityKey),
        UpdateExpression: 'ADD riderCount :minus',
        ConditionExpression: 'riderCount > :zero',
        ExpressionAttributeValues: { ':minus': -1, ':zero': 0 },
      } }] : []),
    ];
  }

  /**
   * #2437: one write of a route's counts when a rider joins it (`was` absent), leaves it (`plan`
   * absent) or changes directions or days on it. A route without the counts has every rider on both
   * directions every day, so they start from the total it was read with, under that condition. A seat
   * is checked on each direction and weekday the rider gains: riders on different days share a seat.
   */
  private countItem(context: RequestContext, route: TransportRoute, plan: RiderPlan | undefined, was: RiderPlan | undefined, seats?: number): TransactItem {
    const delta = (dir: BusTripDirection, day?: number) => (plan && rides(plan, dir, day) ? 1 : 0) - (was && rides(was, dir, day) ? 1 : 0);
    const legacy = route.ridersByDirection === undefined;
    const total = !was ? 1 : !plan ? -1 : 0;
    const values: Record<string, unknown> = {};
    const conditions: string[] = [];
    const sets: string[] = [];
    if (plan) { conditions.push('isActive = :yes'); values[':yes'] = true; }
    else { conditions.push('riderCount > :zero'); values[':zero'] = 0; }
    const gains = BUS_TRIP_DIRECTIONS.flatMap((dir) => WEEKDAYS.filter((day) => delta(dir, day) > 0).map((day) => [dir, day] as const));
    if (legacy) {
      const after = (dir: BusTripDirection, day?: number) => Math.max(0, route.riderCount + delta(dir, day));
      values[':byDir'] = Object.fromEntries(BUS_TRIP_DIRECTIONS.map((dir) => [dir, after(dir)]));
      values[':byDay'] = Object.fromEntries(BUS_TRIP_DIRECTIONS.map((dir) => [dir, WEEKDAYS.map((day) => after(dir, day))]));
      sets.push('ridersByDirection = :byDir', 'ridersByDay = :byDay');
      conditions.push('attribute_not_exists(ridersByDirection) AND riderCount = :read');
      values[':read'] = route.riderCount;
      if (seats !== undefined && gains.length) conditions.push('riderCount < :seats');
    } else {
      const step = (path: string, d: number) => {
        const v = d > 0 ? ':up' : ':down';
        values[v] = d > 0 ? 1 : -1;
        sets.push(`${path} = ${path} + ${v}`);
      };
      for (const dir of BUS_TRIP_DIRECTIONS) {
        if (delta(dir)) step(`ridersByDirection.${dir}`, delta(dir));
        for (const day of WEEKDAYS) if (delta(dir, day)) step(`ridersByDay.${dir}[${day}]`, delta(dir, day));
      }
      if (seats !== undefined) for (const [dir, day] of gains) conditions.push(`ridersByDay.${dir}[${day}] < :seats`);
    }
    if (seats !== undefined && gains.length) values[':seats'] = seats;
    if (total) values[':total'] = total;
    return { Update: {
      TableName: this.table(), Key: this.key(context, route.entityKey),
      UpdateExpression: [sets.length ? `SET ${sets.join(', ')}` : '', total ? 'ADD riderCount :total' : ''].filter(Boolean).join(' '),
      ConditionExpression: conditions.join(' AND '),
      ExpressionAttributeValues: values,
    } };
  }

  private riderDaysOn(context: RequestContext): Promise<boolean> {
    return academicFlagOn('acadTransportRiderDays', context.tenantId);
  }

  private async links(client: DynamoDBDocumentClient, schoolId: string, body: { vehicleId?: string; driverStaffId?: string; feeStructureId?: string }, context: RequestContext, riders = 0): Promise<void> {
    if (body.vehicleId) {
      const vehicle = await this.loadVehicle(client, schoolId, body.vehicleId, context);
      if (!vehicle.isActive) throw new ConflictException({ code: 'TRANSPORT_VEHICLE_RETIRED', message: 'This vehicle is retired', meta: { vehicleId: body.vehicleId } });
      if (vehicle.seats < riders) throw new ConflictException({ code: 'TRANSPORT_SEATS_BELOW_RIDERS', message: `The route has ${riders} riders and this vehicle ${vehicle.seats} seats`, meta: { riders, seats: vehicle.seats } });
    }
    if (body.driverStaffId) await this.staffExists(schoolId, body.driverStaffId, context);
    if (body.feeStructureId) {
      const fee = await this.financeFees.feeStructure(schoolId, body.feeStructureId, context);
      if (!fee) throw new NotFoundException({ code: 'TRANSPORT_FEE_NOT_FOUND', message: 'Finance has no such fee structure at this school', meta: { feeStructureId: body.feeStructureId } });
      if (fee.feeType !== 'transport' || !fee.isActive) {
        throw new ConflictException({ code: 'TRANSPORT_FEE_NOT_TRANSPORT', message: 'The fee structure must be an active transport fee', meta: { feeStructureId: body.feeStructureId, feeType: fee.feeType, isActive: fee.isActive } });
      }
    }
  }

  private stopsOk(stops: RouteStop[]): void {
    const problem = checkStops(stops);
    if (problem) throw new BadRequestException({ code: 'TRANSPORT_STOPS_INVALID', message: problem, meta: {} });
  }

  private async versionedPut(client: DynamoDBDocumentClient, context: RequestContext, item: Row, version: number, code: string,
    event: Parameters<AcademicAuditService['commit']>[3][number], extra?: { names: Record<string, string>; values: Record<string, unknown>; condition: string }): Promise<void> {
    try {
      await this.audit.commit(client, context, [{ Put: {
        TableName: this.table(), Item: item,
        ConditionExpression: extra ? `#v = :v AND ${extra.condition}` : '#v = :v',
        ExpressionAttributeNames: { '#v': 'version', ...extra?.names },
        ExpressionAttributeValues: { ':v': version, ...extra?.values },
      } }], [event]);
    } catch (error) {
      if (failedAt(error, 0)) throw new ConflictException({ code, message: 'It changed meanwhile; read it again and retry', meta: {} });
      throw error;
    }
  }

  private async open(context: RequestContext): Promise<DynamoDBDocumentClient> {
    if (!(await academicFlagOn('acadTransport', context.tenantId))) {
      throw new ConflictException({ code: 'TRANSPORT_DISABLED', message: 'Transport is not turned on for this tenant', meta: { flag: 'acadTransport' } });
    }
    return this.dynamoDb.getClient(context.tenantId, context.jwtToken);
  }

  private async loadVehicle(client: DynamoDBDocumentClient, schoolId: string, vehicleId: string, context: RequestContext): Promise<TransportVehicle> {
    const v = await this.dynamoDb.getItem<TransportVehicle>(client, context.tenantId, TransportKeys.vehicle(schoolId, vehicleId), true);
    if (!v) throw new NotFoundException({ code: 'TRANSPORT_VEHICLE_NOT_FOUND', message: 'No such vehicle at this school', meta: { vehicleId } });
    return v;
  }

  private async loadRoute(client: DynamoDBDocumentClient, schoolId: string, routeId: string, context: RequestContext): Promise<TransportRoute> {
    const r = await this.dynamoDb.getItem<TransportRoute>(client, context.tenantId, TransportKeys.route(schoolId, routeId), true);
    if (!r) throw new NotFoundException({ code: 'TRANSPORT_ROUTE_NOT_FOUND', message: 'No such route at this school', meta: { routeId } });
    return r;
  }

  private roster(client: DynamoDBDocumentClient, schoolId: string, routeId: string, context: RequestContext): Promise<TransportRider[]> {
    return this.every<TransportRider>(client, context, TransportKeys.riderPrefix(schoolId, routeId));
  }

  /** Naming an aide needs `acadBusAides`; clearing one (null) never does, so turning the flag off cannot strand an assignment. */
  private async aideOk(schoolId: string, aideStaffId: string | null | undefined, context: RequestContext): Promise<void> {
    if (!aideStaffId) return;
    if (!(await academicFlagOn('acadBusAides', context.tenantId))) {
      throw new ConflictException({ code: 'TRANSPORT_AIDES_DISABLED', message: 'Bus aides are not turned on for this school', meta: { flag: 'acadBusAides' } });
    }
    await this.staffExists(schoolId, aideStaffId, context);
  }

  /** A driver or aide must work at this school; identity failing is a 503, never a silent yes. */
  private async staffExists(schoolId: string, staffId: string, context: RequestContext): Promise<void> {
    const staff = await this.identityClient.getStaffIfExists(staffId, context).catch(() => {
      throw new ServiceUnavailableException({ code: 'STAFF_LOOKUP_UNAVAILABLE', message: 'Staff records could not be read; try again' });
    });
    if (!staff) {
      throw new NotFoundException({ code: 'TRANSPORT_STAFF_NOT_FOUND', message: 'No staff member has this id', meta: { staffId } });
    }
    if (staff.primarySchoolId !== schoolId && !staff.schoolAssignments?.some((a) => a.schoolId === schoolId)) {
      throw new BadRequestException({ code: 'TRANSPORT_STAFF_NOT_AT_SCHOOL', message: 'Drivers and aides must be staff at this school', meta: { staffId } });
    }
  }

  private async studentInScope(schoolId: string, studentId: string, context: RequestContext): Promise<void> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!(await this.dataScope.checkStudentInScope(scope, studentId, context))) {
      throw new ForbiddenException({ code: 'STUDENT_NOT_IN_SCOPE', message: 'This student is not in your scope at the school', meta: { studentId } });
    }
  }

  private async visibleStudents(schoolId: string, context: RequestContext): Promise<(studentId: string) => boolean> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (scope.type === 'school') return () => true;
    const mine = new Set(scope.studentIds ?? []);
    return (id) => mine.has(id);
  }

  /** The school's own day; a missing time zone refuses rather than dating by UTC. */
  private async today(context: RequestContext): Promise<string> {
    const timeZone = await this.identityClient.getTenantTimezone(context).catch(() => null);
    if (!timeZone) throw new ServiceUnavailableException({ code: 'TRANSPORT_TIMEZONE_UNAVAILABLE', message: 'The school\'s time zone could not be read; try again', meta: {} });
    return localIsoDate(timeZone);
  }

  private async every<T>(client: DynamoDBDocumentClient, context: RequestContext, prefix: string): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<T>(client, context.tenantId, prefix, undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    }, PAGE);
  }

  private registrationOf(raw: string): string {
    try {
      return normaliseRegistration(raw);
    } catch (error) {
      throw new BadRequestException({ code: 'TRANSPORT_REGISTRATION_INVALID', message: (error as Error).message, meta: { registrationNumber: raw } });
    }
  }

  private stamp(context: RequestContext): Stamp {
    const now = new Date().toISOString();
    return { createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1 };
  }

  private key(context: RequestContext, entityKey: string) {
    return { tenantId: context.tenantId, entityKey };
  }

  private table(): string {
    return this.dynamoDb.getTableName();
  }
}

function pick(row: object, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((k) => k !== 'version').map((k) => [k, (row as Record<string, unknown>)[k]]));
}

/** The last day a period is billed when the student is taken off: today, or no day at all (the day before it began) if it has not begun. */
function lastBilledDay(from: string, today: string): string {
  return today >= from ? today : dayBefore(from);
}

function withFeeSync<T extends TransportAssignment>(row: T, periods: TransportFeePeriod[]): T & { feeSync?: 'pending' | 'done' } {
  const mine = row.fee && periods.find((p) => p.periodId === row.fee!.periodId);
  return mine ? { ...row, feeSync: mine.sync } : row;
}

function riderDaysDisabled(): ConflictException {
  return new ConflictException({ code: 'TRANSPORT_RIDER_DAYS_DISABLED', message: 'A rider\'s directions and days are not turned on for this school', meta: { flag: 'acadTransportRiderDays' } });
}

const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6] as const;

/** Whether the plan rides that direction, on that weekday when one is given; nothing stored means always. */
function rides(plan: RiderPlan, dir: BusTripDirection, day?: number): boolean {
  return (!plan.directions || plan.directions.includes(dir)) && (day === undefined || !plan.days || plan.days.includes(day));
}

function samePlan(a: RiderPlan, b: RiderPlan): boolean {
  return BUS_TRIP_DIRECTIONS.every((dir) => WEEKDAYS.every((day) => rides(a, dir, day) === rides(b, dir, day)));
}

/** The seats the route's riders take: its fullest direction and weekday, or every rider on a route without the counts. */
function seatsTaken(route: TransportRoute): number {
  return route.ridersByDay ? Math.max(0, ...BUS_TRIP_DIRECTIONS.flatMap((dir) => route.ridersByDay![dir])) : route.riderCount;
}

/** The route as read: the counts while the switch is on (every rider, every day, on a route without them), none while it is off. */
function withCounts(route: TransportRoute, on: boolean): TransportRoute {
  const { ridersByDirection, ridersByDay, ...rest } = route;
  if (!on) return rest;
  return {
    ...rest,
    ridersByDirection: ridersByDirection ?? { to_school: route.riderCount, from_school: route.riderCount },
    ridersByDay: ridersByDay ?? { to_school: WEEKDAYS.map(() => route.riderCount), from_school: WEEKDAYS.map(() => route.riderCount) },
  };
}
