import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { parseStudentCardCode, studentCardCode, type AttendanceScanResultDto } from '@aibrains/shared-types';
import { academicFlagOn } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { SectionAttendanceService } from '../section-attendance/section-attendance.service';
import type { RequestContext } from '../common/entities/base.entity';
import { DeviceKeys, EVENT_MAX_AHEAD_MS, deviceEventMutationId, deviceKeyMatches, localDateTime, normaliseCredential, type PersonType } from './devices-rules';
import type { CredentialRow, DeviceRow } from './devices.service';
import type { DeviceEventBatchBody } from './devices.dto';

export interface DeviceEventResult {
  eventId: string;
  personType?: PersonType;
  personId?: string;
  /** Set when the event marked nothing for a reason of its own. */
  code?: string;
  marks: AttendanceScanResultDto['marks'];
}

/**
 * #1934 follow-up — a device's reads become attendance. A bridge (a gate
 * phone, a school PC or a vendor adapter) signs in as staff who may take
 * attendance and relays the reads with the device's key. A student's arrival
 * goes through the QR scan path (`markScans`): present, with the read's local
 * time, in the register classroom, never over a person's mark, and replayed
 * by its event id. Behind `acadDevices`; the scan path needs `acadDayState`.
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
      if (event.direction === 'out') { result.code = 'DEVICE_EVENT_EXIT_NOT_RECORDED'; continue; }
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
      if (person.personType === 'staff') { result.code = 'DEVICE_EVENT_STAFF_NOT_RECORDED'; continue; }

      const local = localDateTime(event.occurredAt, timeZone);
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
