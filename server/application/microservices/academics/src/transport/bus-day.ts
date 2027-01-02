import { QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, localIsoDate } from '@app/common-utils';
import type { SchoolCalendarStudentDay } from '@aibrains/shared-types';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import { userRecordBlocked } from '../common/record-access';
import type { LiveTrip, Ride, TripStopsRow } from './bus-tracking.service';
import { BusKeys, STOP_TIMES_TRIPS, lateMinutes, learnStopTimes } from './bus-tracking-rules';
import { TransportKeys } from './transport-rules';
import { notRidingForStudent } from './plan-changes.service';
import type { TransportAssignment, TransportRoute, TransportVehicle } from './transport.service';

export type BusDay = SchoolCalendarStudentDay['bus'];
type Direction = LiveTrip['direction'];

/**
 * One child's bus on a day, for their own family: the planned stop times and,
 * for today, when they got on and off. Ride times outlive the trip. A guardian
 * the school marked `contactRestricted` gets nothing.
 */
export async function busDay(
  db: DynamoDBClientService, client: DynamoDBDocumentClient, context: RequestContext,
  { schoolId, studentId, date, timeZone }: { schoolId: string; studentId: string; date: string; timeZone: string },
): Promise<BusDay> {
  const { tenantId } = context;
  const [transport, tracking] = await Promise.all([academicFlagOn('acadTransport', context.tenantId), academicFlagOn('acadBusTracking', context.tenantId)]);
  if (!transport || !tracking) return null;
  const student = await db.getItem<Student>(client, tenantId, EntityKeyBuilder.student(studentId));
  if (!student || userRecordBlocked(student, context.userId) || student.guardians?.some((g) => g.userId === context.userId && g.contactRestricted)) return null;
  const assignment = await db.getItem<TransportAssignment>(client, tenantId, TransportKeys.assignment(schoolId, studentId), true);
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  if (!assignment || assignment.startsOn > date || (assignment.days && !assignment.days.includes(weekday))) return null;
  const route = await db.getItem<TransportRoute>(client, tenantId, TransportKeys.route(schoolId, assignment.routeId), true);
  if (!route) return null;
  const vehicle = route.vehicleId
    ? await db.getItem<TransportVehicle>(client, tenantId, TransportKeys.vehicle(schoolId, route.vehicleId), true)
    : null;
  const rides = (direction: Direction) => !assignment.directions || assignment.directions.includes(direction);
  const away = await academicFlagOn('acadTransportPlanChanges', context.tenantId)
    ? (await notRidingForStudent(db, client, tenantId, schoolId, studentId, date)).filter((e) => e.date === date).map((e) => e.direction)
    : [];
  const planned = (direction: Direction, stopId: string) =>
    rides(direction) && !away.includes(direction) ? route.stops.find((s) => s.stopId === stopId) : undefined;
  const pickup = planned('to_school', assignment.pickupStopId);
  const drop = planned('from_school', assignment.dropStopId);

  const isToday = date === localIsoDate(timeZone);
  const live = isToday ? await db.getItem<LiveTrip>(client, tenantId, BusKeys.live(schoolId, route.routeId), true) : null;
  const ridden = async (direction: Direction) => {
    if (!isToday || !rides(direction)) return null;
    const page = await client.send(new QueryCommand({
      TableName: db.getTableName(),
      KeyConditionExpression: 'tenantId = :tenant AND begins_with(entityKey, :prefix)',
      ExpressionAttributeValues: { ':tenant': tenantId, ':prefix': BusKeys.stopTimesPrefix(schoolId, route.routeId, direction) },
      ScanIndexForward: false,
      Limit: STOP_TIMES_TRIPS + 1,
    }));
    const rows = (page.Items ?? []) as TripStopsRow[];
    const ended = rows.filter((r) => localIsoDate(timeZone, new Date(r.startedAt)) === date);
    const tripIds = [...new Set([
      ...(live && live.direction === direction && localIsoDate(timeZone, new Date(live.startedAt)) === date ? [live.tripId] : []),
      ...ended.map((r) => r.tripId),
    ])];
    for (const tripId of tripIds) {
      const ride = await db.getItem<Ride>(client, tenantId, BusKeys.ride(schoolId, tripId, studentId), true);
      if (!ride) continue;
      const row = rows.find((r) => r.tripId === tripId);
      const late = direction === 'to_school' && row
        ? lateMinutes(row, learnStopTimes(rows.filter((r) => r.tripId !== tripId).slice(0, STOP_TIMES_TRIPS)))
        : undefined;
      return {
        ...(ride.boardedAt && { boardedAt: ride.boardedAt }),
        ...(ride.droppedAt && { droppedAt: ride.droppedAt }),
        ...(late !== undefined && { lateMinutes: late }),
      };
    }
    return null;
  };
  const [toSchool, fromSchool] = await Promise.all([ridden('to_school'), ridden('from_school')]);
  return {
    routeName: route.name,
    ...(vehicle && { busLabel: vehicle.label }),
    ...(pickup && { pickupStopName: pickup.name, ...(pickup.pickupTime && { plannedPickupTime: pickup.pickupTime }) }),
    ...(drop && { dropStopName: drop.name, ...(drop.dropTime && { plannedDropTime: drop.dropTime }) }),
    toSchool,
    fromSchool,
  };
}
