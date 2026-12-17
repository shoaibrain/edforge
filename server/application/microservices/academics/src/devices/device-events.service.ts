import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { parseStudentCardCode, studentCardCode, type AttendanceScanResultDto } from '@aibrains/shared-types';
import { academicFlagOn } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { SectionAttendanceService } from '../section-attendance/section-attendance.service';
import type { RequestContext } from '../common/entities/base.entity';
import { DeviceKeys, EVENT_MAX_AHEAD_MS, deviceEventMutationId, deviceKeyMatches, localDateTime, normaliseCredential, punchExpiry, type PersonType } from './devices-rules';
import type { CredentialRow, DeviceRow } from './devices.service';
import type { DeviceEventBatchBody } from './devices.dto';

export interface DeviceEventResult {
  eventId: string;
  personType?: PersonType;
  personId?: string;
  /** Set when the event marked nothing for a reason of its own. */
  code?: string;
  /** The read's effect on the person's day log: `recorded`, or `kept` when an earlier arrival or a later exit is already there. */
  punch?: 'recorded' | 'kept';
  marks: AttendanceScanResultDto['marks'];
}

/**
 * #1934 follow-up — a device's reads become attendance. A bridge (a gate
 * phone, a school PC or a vendor adapter) signs in as staff who may take
 * attendance and relays the reads with the device's key. A student's arrival
 * goes through the QR scan path (`markScans`): present, with the read's local
 * time, in the register classroom, never over a person's mark, and replayed
 * by its event id. Every resolved read, a staff member's or an exit too, is
 * also kept on the person's day log (first arrival, last exit); a staff
 * member's hajiri stays the principal's to confirm in identity. Behind
 * `acadDevices`; the scan path needs `acadDayState`.
 */
@Injectable()
export class DeviceEventsService {
  private readonly logger = new Logger(DeviceEventsService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly identityClient: IdentityClientService,
    private readonly attendance: SectionAttendanceService,
  ) {}

  async record(body: DeviceEventBatchBody, context: RequestContext): Promise<{ schoolId: string; deviceId: string; results: DeviceEventResult[] }> {
    const { schoolId, deviceId } = body;
    if (!(await academicFlagOn('acadDevices', context.tenantId))) {
      throw new NotFoundException({ code: 'DEVICES_DISABLED', message: 'Attendance devices are not turned on for this school', meta: { flag: 'acadDevices' } });
    }
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const device = await this.dynamoDb.getItem<DeviceRow>(client, context.tenantId, DeviceKeys.device(schoolId, deviceId), true);
    if (!device || !deviceKeyMatches(body.deviceKey, device.keyHash)) {
      throw new ForbiddenException({ code: 'DEVICE_KEY_INVALID', message: 'Unknown device or wrong device key', meta: {} });
    }
    if (device.status !== 'active') throw new ConflictException({ code: 'DEVICE_RETIRED', message: 'This device is retired', meta: { deviceId } });
    const timeZone = await this.identityClient.getTenantTimezone(context).catch(() => null);
    if (!timeZone) throw new ServiceUnavailableException({ code: 'DEVICE_TIMEZONE_UNAVAILABLE', message: 'The school\'s time zone could not be read; send again', meta: {} });

    const now = Date.now();
    const owners = new Map<string, CredentialRow | null>();
    const results: DeviceEventResult[] = [];
    const scans: Array<{ code: string; date: string; checkInTime: string; mutationId: string }> = [];
    const pending = new Map<string, DeviceEventResult>();

    for (const event of body.events) {
      const result: DeviceEventResult = { eventId: event.eventId, marks: [] };
      results.push(result);
      if (!device.accepts.includes(event.kind)) { result.code = 'DEVICE_KIND_NOT_ACCEPTED'; continue; }
      if (Date.parse(event.occurredAt) > now + EVENT_MAX_AHEAD_MS) { result.code = 'DEVICE_EVENT_IN_FUTURE'; continue; }

      let person: { personType: PersonType; personId: string } | undefined;
      if (event.kind === 'qr') {
        const studentId = parseStudentCardCode(event.value);
        if (studentId) person = { personType: 'student', personId: studentId };
      } else {
        const value = normaliseCredential(event.value);
        if (value) {
          const key = DeviceKeys.credential(schoolId, event.kind, value);
          if (!owners.has(key)) owners.set(key, await this.dynamoDb.getItem<CredentialRow>(client, context.tenantId, key, true));
          const owner = owners.get(key);
          if (owner) person = { personType: owner.personType, personId: owner.personId };
        }
      }
      if (!person) { result.code = 'DEVICE_CREDENTIAL_UNKNOWN'; continue; }
      Object.assign(result, person);

      const local = localDateTime(event.occurredAt, timeZone);
      const exit = event.direction === 'out';
      result.punch = await this.punch(client, context, schoolId, deviceId, person, local, new Date(event.occurredAt).toISOString(), exit);
      if (exit || person.personType === 'staff') continue;
      const mutationId = deviceEventMutationId(schoolId, deviceId, event.eventId);
      scans.push({ code: studentCardCode(person.personId), date: local.date, checkInTime: local.time, mutationId });
      pending.set(mutationId, result);
    }

    if (scans.length) {
      const marked = await this.attendance.markScans({ schoolId, scans }, context);
      for (const r of marked.results) {
        const result = pending.get(r.mutationId);
        if (!result) continue;
        result.marks = r.marks;
        if (r.code) result.code = r.code;
      }
    }
    await this.seen(client, context, device);
    return { schoolId, deviceId, results };
  }

  /**
   * Keeps the earliest arrival and the latest exit of the person's school day.
   * A resent or older read fails the condition and changes nothing, so the log
   * needs no event ids of its own. Not audited: it is the device's raw log.
   */
  private async punch(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    schoolId: string,
    deviceId: string,
    person: { personType: PersonType; personId: string },
    local: { date: string; time: string },
    at: string,
    exit: boolean,
  ): Promise<'recorded' | 'kept'> {
    const [when, clock, device] = exit ? ['lastOutAt', 'lastOut', 'lastOutDeviceId'] : ['firstInAt', 'firstIn', 'firstInDeviceId'];
    try {
      await client.send(new UpdateCommand({
        TableName: this.dynamoDb.getTableName(),
        Key: { tenantId: context.tenantId, entityKey: DeviceKeys.punch(schoolId, local.date, person.personType, person.personId) },
        UpdateExpression: `SET entityType = :type, schoolId = :school, #date = :date, personType = :pt, personId = :pid, #ttl = if_not_exists(#ttl, :ttl), ${when} = :at, ${clock} = :clock, ${device} = :device, updatedAt = :now`,
        ConditionExpression: exit ? 'attribute_not_exists(lastOutAt) OR lastOutAt < :at' : 'attribute_not_exists(firstInAt) OR firstInAt > :at',
        ExpressionAttributeNames: { '#date': 'date', '#ttl': 'ttl' },
        ExpressionAttributeValues: {
          ':type': 'DEVICE_PUNCH', ':school': schoolId, ':date': local.date, ':pt': person.personType, ':pid': person.personId,
          ':ttl': punchExpiry(local.date), ':at': at, ':clock': local.time, ':device': deviceId, ':now': new Date().toISOString(),
        },
      }));
      return 'recorded';
    } catch (error) {
      if ((error as { name?: string })?.name === 'ConditionalCheckFailedException') return 'kept';
      throw error;
    }
  }

  /** When the device last reached EdForge; not audited, and a failure here never fails the batch. */
  private async seen(client: Awaited<ReturnType<DynamoDBClientService['getClient']>>, context: RequestContext, device: DeviceRow): Promise<void> {
    try {
      await client.send(new UpdateCommand({
        TableName: this.dynamoDb.getTableName(),
        Key: { tenantId: context.tenantId, entityKey: device.entityKey },
        UpdateExpression: 'SET lastSeenAt = :now',
        ConditionExpression: 'attribute_exists(entityKey)',
        ExpressionAttributeValues: { ':now': new Date().toISOString() },
      }));
    } catch (error) {
      this.logger.warn(`device lastSeenAt not updated for ${device.deviceId}: ${(error as Error).message}`);
    }
  }
}
