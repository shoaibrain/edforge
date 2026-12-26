import { Injectable, Logger } from '@nestjs/common';
import { UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import { SystemMessagesService } from '../messaging/system/system-messages.service';
import { TransportKeys } from './transport-rules';
import type { TransportRider, TransportRoute } from './transport.service';
import type { LocationFix } from '@aibrains/shared-types';
import { skippedRecipients } from '../messaging/family-recipients';
import { RIDE_RETENTION_DAYS, alertGuardians, stopsNear } from './bus-tracking-rules';
import type { LiveTrip } from './bus-tracking.service';

const SOURCE = 'transport.bus_alert';

type RideAlert = 'boarded' | 'dropped' | 'notAtStop' | 'staysOnBus';

function rideMessage(event: RideAlert, name: string, route: string, time: string): { title: string; body: string } {
  switch (event) {
    case 'boarded': return { title: 'On the bus', body: `${name} got on ${route} at ${time}.` };
    case 'dropped': return { title: 'Off the bus', body: `${name} got off ${route} at ${time}.` };
    case 'notAtStop': return { title: 'Not at the stop', body: `${name} was not at the stop for ${route} at ${time}.` };
    case 'staysOnBus': return { title: 'Still on the bus', body: `${name} stayed on ${route} at ${time} and is going back to school. Please contact the school.` };
  }
}

/**
 * #1935 (C4.5) — guardian alerts from a running trip, sent in-app through the
 * system-message API (#1798): the bus near the child's stop, the child on the
 * bus, the child off the bus. An alert never fails the driver's ping or scan:
 * any error is logged and dropped. Each alert is sent once (dedupe key per
 * trip), and only to linked guardians without a contact restriction, of a
 * rider still at their own school (which may differ from the route's).
 */
@Injectable()
export class BusAlertsService {
  private readonly logger = new Logger(BusAlertsService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
    private readonly systemMessages: SystemMessagesService,
  ) {}

  /** A boarding or drop scan was recorded: tell the child's guardians, naming the route and the school's local time. */
  async rideRecorded(client: DynamoDBDocumentClient, context: RequestContext, trip: LiveTrip, studentId: string, event: RideAlert, at: string, undone?: string, correction = false): Promise<void> {
    try {
      if (!(await academicFlagOn('acadSystemMessages', context.tenantId))) return;
      const [student, route] = await Promise.all([
        this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId)),
        this.dynamoDb.getItem<TransportRoute>(client, context.tenantId, TransportKeys.route(trip.schoolId, trip.routeId), true),
      ]);
      if (!student) return;
      const recipients = alertGuardians(student);
      this.logger.log({ action: 'bus_alert.recipients', kind: event, sent: recipients.length, skipped: skippedRecipients([student]) });
      if (recipients.length === 0) return;
      const time = await this.localTime(at, context);
      const name = student.preferredName || student.firstName;
      const routeName = route?.name ?? 'the school bus';
      await this.send(context, {
        schoolId: trip.schoolId, source: SOURCE, category: 'transport',
        dedupeKey: `${trip.tripId}:${studentId}:${event}${undone ? `:${undone}` : ''}${correction ? `:undo:${at}` : ''}`,
        recipients,
        ...(correction
          ? { title: 'Bus update corrected', body: `The bus crew took back an earlier update about ${name} on ${routeName}. Open the app for the latest.` }
          : rideMessage(event, name, routeName, time)),
        link: `/transport/students/${studentId}/bus`,
        studentId, ...(name ? { studentFirstName: name } : {}),
        retentionDays: RIDE_RETENTION_DAYS,
      });
    } catch (error) {
      this.logger.warn({ action: 'bus_alert.failed', kind: event, tripId: trip.tripId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** The crew took a tap back: tell the guardians the earlier message was wrong. */
  async rideUndone(client: DynamoDBDocumentClient, context: RequestContext, trip: LiveTrip, studentId: string, event: RideAlert, at: string): Promise<void> {
    await this.rideRecorded(client, context, trip, studentId, event, at, undefined, true);
  }

  /**
   * A fix was kept: for each stop of the route the bus is now near, claim the
   * stop on the trip's row (once per trip), then tell the guardians of the
   * riders who get on there (to school) or off there (from school).
   */
  async fixKept(client: DynamoDBDocumentClient, context: RequestContext, trip: LiveTrip, fix: LocationFix): Promise<void> {
    try {
      if (!(await academicFlagOn('acadSystemMessages', context.tenantId))) return;
      const route = await this.dynamoDb.getItem<TransportRoute>(client, context.tenantId, TransportKeys.route(trip.schoolId, trip.routeId), true);
      if (!route) return;
      const claimed = new Set(trip.alertedStops ?? []);
      for (const stop of stopsNear(route.stops, fix).filter((s) => !claimed.has(s.stopId))) {
        if (!(await this.claimStop(client, context, trip, stop.stopId))) continue;
        const riders = (await this.dynamoDb.query<TransportRider>(client, context.tenantId, TransportKeys.riderPrefix(trip.schoolId, trip.routeId), undefined, undefined, undefined, 500)).items
          .filter((r) => (trip.direction === 'to_school' ? r.pickupStopId : r.dropStopId) === stop.stopId);
        if (riders.length === 0) continue;
        const students = await this.dynamoDb.batchGetItems<Student>(client, riders.map((r) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(r.studentId) })));
        const inTenant = students.filter((s) => s.tenantId === context.tenantId);
        const recipients = [...new Set(inTenant.flatMap((s) => alertGuardians(s)))];
        this.logger.log({ action: 'bus_alert.recipients', kind: 'near_stop', sent: recipients.length, skipped: skippedRecipients(inTenant) });
        if (recipients.length === 0) continue;
        await this.send(context, {
          schoolId: trip.schoolId, source: SOURCE, category: 'transport',
          dedupeKey: `${trip.tripId}:${stop.stopId}:near`,
          recipients,
          title: 'Bus near your stop',
          pushTitle: 'Bus near your stop',
          body: `${route.name} is close to ${stop.name}.`,
          retentionDays: RIDE_RETENTION_DAYS,
        });
      }
    } catch (error) {
      this.logger.warn({ action: 'bus_alert.failed', kind: 'near_stop', tripId: trip.tripId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * In-app, and with `acadTransportPush` on a push too. A lock screen may be
   * read by anyone holding the phone, so the push names no child, route or stop.
   */
  private async send(context: RequestContext, alert: Omit<Parameters<SystemMessagesService['send']>[1], 'channels'>): Promise<void> {
    await this.systemMessages.send(context, { ...alert, channels: ['in_app'] });
    if (!(await academicFlagOn('acadTransportPush', context.tenantId))) return;
    await this.systemMessages.send(context, {
      ...alert, dedupeKey: `${alert.dedupeKey}:push`, title: 'School bus', pushTitle: 'School bus', body: 'There is an update about the school bus.', channels: ['push'],
    });
  }

  /** Marks the stop as alerted on this trip; false when another ping got there first or the trip changed. */
  private async claimStop(client: DynamoDBDocumentClient, context: RequestContext, trip: LiveTrip, stopId: string): Promise<boolean> {
    try {
      await client.send(new UpdateCommand({
        TableName: this.dynamoDb.getTableName(),
        Key: { tenantId: context.tenantId, entityKey: trip.entityKey },
        UpdateExpression: 'ADD alertedStops :set',
        ConditionExpression: 'tripId = :trip AND (attribute_not_exists(alertedStops) OR NOT contains(alertedStops, :stop))',
        ExpressionAttributeValues: { ':set': new Set([stopId]), ':trip': trip.tripId, ':stop': stopId },
      }));
      return true;
    } catch (error) {
      if ((error as { name?: string }).name === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  }

  private async localTime(at: string, context: RequestContext): Promise<string> {
    const timeZone = (await this.identityClient.getTenantTimezone(context)) ?? 'UTC';
    return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(at));
  }
}
