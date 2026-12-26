import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey, queryEveryPage, asked } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import type { RequestContext } from '../common/entities/base.entity';
import { DeviceKeys, failedAt, newDeviceKey, normaliseCredential } from './devices-rules';
import type {
  CreateDeviceDto,
  DeviceCredentialKind,
  DeviceMappedKind,
  DevicePersonType,
  SetDeviceCredentialDto,
  UpdateDeviceDto,
} from '@aibrains/shared-types';

export interface DeviceRow {
  tenantId: string;
  entityKey: string;
  entityType: 'DEVICE';
  schoolId: string;
  deviceId: string;
  label: string;
  location?: string;
  accepts: DeviceCredentialKind[];
  status: 'active' | 'retired';
  keyHash: string;
  keyHint: string;
  keyIssuedAt: string;
  lastSeenAt?: string;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
  version: number;
}

export interface PunchRow {
  tenantId: string;
  entityKey: string;
  schoolId: string;
  date: string;
  personType: DevicePersonType;
  personId: string;
  firstIn?: string;
  firstInAt?: string;
  firstInDeviceId?: string;
  lastOut?: string;
  lastOutAt?: string;
  lastOutDeviceId?: string;
}
export type PunchView = Omit<PunchRow, 'tenantId' | 'entityKey'>;

function punchView(r: PunchRow): PunchView {
  return {
    schoolId: r.schoolId, date: r.date, personType: r.personType, personId: r.personId,
    firstIn: r.firstIn, firstInAt: r.firstInAt, firstInDeviceId: r.firstInDeviceId,
    lastOut: r.lastOut, lastOutAt: r.lastOutAt, lastOutDeviceId: r.lastOutDeviceId,
  };
}

export type DeviceView = Omit<DeviceRow, 'tenantId' | 'entityKey' | 'entityType' | 'keyHash'>;

export interface CredentialRow {
  tenantId: string;
  entityKey: string;
  entityType: 'DEVICE_CRED' | 'DEVICE_CRED_OF';
  schoolId: string;
  kind: DeviceMappedKind;
  value: string;
  personType: DevicePersonType;
  personId: string;
  createdAt: string;
  createdBy: string;
}

export type CredentialView = Pick<CredentialRow, 'kind' | 'value' | 'personType' | 'personId' | 'createdAt' | 'createdBy'>;

/**
 * #1934 follow-up — the school's attendance devices and the cards and
 * enrolment numbers they read. Behind `acadDevices`. Registering a device or
 * changing its key needs `students:manage`; mapping a card needs
 * `students:edit`, and for staff also `staff:edit`. Rules in devices-rules.ts.
 */
@Injectable()
export class DevicesService {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly audit: AcademicAuditService,
    private readonly identityClient: IdentityClientService,
  ) {}

  // ── devices ─────────────────────────────────────────────────────────────

  async list(schoolId: string, context: RequestContext): Promise<{ items: DeviceView[] }> {
    const client = await this.open(context);
    const rows = await this.every<DeviceRow>(client, context, DeviceKeys.devicePrefix(schoolId));
    return { items: rows.sort((a, b) => a.label.localeCompare(b.label)).map(deviceView) };
  }

  /** The key is in this answer only; EdForge keeps its hash. */
  async create(body: CreateDeviceDto, context: RequestContext): Promise<{ device: DeviceView; deviceKey: string }> {
    const client = await this.open(context);
    const deviceId = randomUUID();
    const key = newDeviceKey();
    const now = new Date().toISOString();
    const row: DeviceRow = {
      tenantId: context.tenantId, entityKey: DeviceKeys.device(body.schoolId, deviceId), entityType: 'DEVICE', schoolId: body.schoolId, deviceId,
      label: body.label, ...(body.location && { location: body.location }), accepts: [...new Set(body.accepts)], status: 'active',
      keyHash: key.hash, keyHint: key.hint, keyIssuedAt: now,
      createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1,
    };
    await this.audit.commit(client, context, [{ Put: { TableName: this.table(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } }], [{
      schoolId: body.schoolId, action: 'DEVICE_REGISTERED', target: { type: 'attendance_device', id: deviceId }, after: { label: row.label, accepts: row.accepts },
    }]);
    return { device: deviceView(row), deviceKey: key.key };
  }

  async update(deviceId: string, body: UpdateDeviceDto, context: RequestContext): Promise<DeviceView> {
    const client = await this.open(context);
    const current = await this.load(client, body.schoolId, deviceId, context);
    const { schoolId, version, location, ...changes } = body;
    const next: DeviceRow = { ...current, ...changes, ...(changes.accepts && { accepts: [...new Set(changes.accepts)] }), updatedAt: new Date().toISOString(), updatedBy: context.userId, version: version + 1 };
    if (location === null) delete next.location;
    else if (location) next.location = location;
    await this.versionedPut(client, context, next, version, {
      schoolId, action: body.status === 'retired' && current.status !== 'retired' ? 'DEVICE_RETIRED' : 'DEVICE_UPDATED',
      target: { type: 'attendance_device', id: deviceId },
      before: { label: current.label, location: current.location ?? null, accepts: current.accepts, status: current.status },
      after: { label: next.label, location: next.location ?? null, accepts: next.accepts, status: next.status },
    });
    return deviceView(next);
  }

  /** A new key replaces the old one at once: the old key stops working with this write. */
  async rotateKey(deviceId: string, schoolId: string, version: number, context: RequestContext): Promise<{ device: DeviceView; deviceKey: string }> {
    const client = await this.open(context);
    const current = await this.load(client, schoolId, deviceId, context);
    const key = newDeviceKey();
    const now = new Date().toISOString();
    const next: DeviceRow = { ...current, keyHash: key.hash, keyHint: key.hint, keyIssuedAt: now, updatedAt: now, updatedBy: context.userId, version: version + 1 };
    await this.versionedPut(client, context, next, version, { schoolId, action: 'DEVICE_KEY_ROTATED', target: { type: 'attendance_device', id: deviceId }, after: { keyHint: key.hint } });
    return { device: deviceView(next), deviceKey: key.key };
  }

  // ── credentials ─────────────────────────────────────────────────────────

  async credentialsOf(schoolId: string, personType: DevicePersonType, personId: string, context: RequestContext): Promise<{ items: CredentialView[] }> {
    const client = await this.open(context);
    await this.personAllowed(schoolId, personType, personId, context);
    const rows = await this.every<CredentialRow>(client, context, DeviceKeys.credentialsOfPrefix(schoolId, personType, personId));
    return { items: rows.map(credentialView) };
  }

  /**
   * Maps a card or enrolment number to a person. It belongs to one person per
   * school: a number already mapped to someone else is 409 until removed there.
   * Mapping the same number to the same person again changes nothing.
   */
  async setCredential(body: SetDeviceCredentialDto, context: RequestContext): Promise<CredentialView> {
    const client = await this.open(context);
    const value = this.valueOf(body.value);
    await this.personAllowed(body.schoolId, body.personType, body.personId, context);
    const now = new Date().toISOString();
    const base = { tenantId: context.tenantId, schoolId: body.schoolId, kind: body.kind, value, personType: body.personType, personId: body.personId, createdAt: now, createdBy: context.userId };
    const current = await this.dynamoDb.getItem<CredentialRow>(client, context.tenantId, DeviceKeys.credential(body.schoolId, body.kind, value), true);
    if (current && current.personType === body.personType && current.personId === body.personId) return credentialView(current);
    try {
      await this.audit.commit(client, context, [
        { Put: { TableName: this.table(), Item: { ...base, entityKey: DeviceKeys.credential(body.schoolId, body.kind, value), entityType: 'DEVICE_CRED' }, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        { Put: { TableName: this.table(), Item: { ...base, entityKey: DeviceKeys.credentialOf(body.schoolId, body.personType, body.personId, body.kind, value), entityType: 'DEVICE_CRED_OF' } } },
      ], [{ schoolId: body.schoolId, action: 'DEVICE_CREDENTIAL_MAPPED', target: { type: body.personType, id: body.personId }, after: { kind: body.kind, valueEnd: value.slice(-4) } }]);
    } catch (error) {
      if (failedAt(error, 0)) throw new ConflictException({ code: 'DEVICE_CREDENTIAL_TAKEN', message: 'This number already belongs to someone else at this school; remove it there first', meta: { kind: body.kind } });
      throw error;
    }
    return credentialView(base as CredentialRow);
  }

  async removeCredential(schoolId: string, kind: DeviceMappedKind, raw: string, context: RequestContext): Promise<void> {
    const client = await this.open(context);
    const value = this.valueOf(raw);
    const current = await this.dynamoDb.getItem<CredentialRow>(client, context.tenantId, DeviceKeys.credential(schoolId, kind, value), true);
    if (!current) throw new NotFoundException({ code: 'DEVICE_CREDENTIAL_NOT_FOUND', message: 'This number is not mapped at this school', meta: { kind } });
    await this.personAllowed(schoolId, current.personType, current.personId, context);
    try {
      await this.audit.commit(client, context, [
        { Delete: { TableName: this.table(), Key: this.key(context, current.entityKey), ConditionExpression: 'personId = :p', ExpressionAttributeValues: { ':p': current.personId } } },
        { Delete: { TableName: this.table(), Key: this.key(context, DeviceKeys.credentialOf(schoolId, current.personType, current.personId, kind, value)) } },
      ], [{ schoolId, action: 'DEVICE_CREDENTIAL_REMOVED', target: { type: current.personType, id: current.personId }, before: { kind, valueEnd: value.slice(-4) } }]);
    } catch (error) {
      if (failedAt(error, 0)) throw new ConflictException({ code: 'DEVICE_CREDENTIAL_CHANGED', message: 'This number changed meanwhile; read it again', meta: { kind } });
      throw error;
    }
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  /** A student must be in the caller's scope at the school; a staff member needs `staff:edit` too. */
  private async personAllowed(schoolId: string, personType: DevicePersonType, personId: string, context: RequestContext): Promise<void> {
    if (personType === 'student') {
      const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
      if (!(await this.dataScope.checkStudentInScope(scope, personId, context))) {
        throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'No such student at this school', meta: { studentId: personId } });
      }
      return;
    }
    if (!(asked(await this.identityClient.checkPermission(context.userId, 'staff', 'edit', schoolId, context))).allowed) {
      throw new ForbiddenException({ code: 'DEVICE_STAFF_NOT_ALLOWED', message: 'Mapping a staff card needs permission to edit staff', meta: {} });
    }
    const staff = await this.identityClient.getStaffIfExists(personId, context);
    if (!staff) throw new NotFoundException({ code: 'STAFF_NOT_FOUND', message: 'No staff member has this id', meta: { staffId: personId } });
    if (staff.primarySchoolId !== schoolId && !staff.schoolAssignments?.some((a) => a.schoolId === schoolId)) {
      throw new BadRequestException({ code: 'DEVICE_STAFF_NOT_AT_SCHOOL', message: 'This staff member does not work at this school', meta: { staffId: personId } });
    }
  }

  /**
   * One school day's device log for students or staff: first arrival and last
   * exit per person. Students: only those in the caller's scope. Staff: needs
   * permission to edit staff, like mapping a staff card.
   */
  async punches(schoolId: string, date: string, personType: DevicePersonType, context: RequestContext): Promise<{ items: PunchView[] }> {
    const client = await this.open(context);
    let keep: (row: PunchRow) => boolean = () => true;
    if (personType === 'staff') {
      if (!(asked(await this.identityClient.checkPermission(context.userId, 'staff', 'edit', schoolId, context))).allowed) {
        throw new ForbiddenException({ code: 'DEVICE_STAFF_NOT_ALLOWED', message: 'Reading staff device logs needs permission to edit staff', meta: {} });
      }
    } else {
      const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
      keep = (row) => this.dataScope.isStudentInScope(scope, row.personId);
    }
    const rows = await this.every<PunchRow>(client, context, DeviceKeys.punchPrefix(schoolId, date, personType));
    return { items: rows.filter(keep).map(punchView) };
  }

  private valueOf(raw: string): string {
    const value = normaliseCredential(raw);
    if (!value) throw new BadRequestException({ code: 'DEVICE_CREDENTIAL_INVALID', message: 'A card or enrolment number is 1 to 64 letters and digits', meta: {} });
    return value;
  }

  private async open(context: RequestContext): Promise<DynamoDBDocumentClient> {
    if (!(await academicFlagOn('acadDevices', context.tenantId))) {
      throw new NotFoundException({ code: 'DEVICES_DISABLED', message: 'Attendance devices are not turned on for this school', meta: { flag: 'acadDevices' } });
    }
    return this.dynamoDb.getClient(context.tenantId, context.jwtToken);
  }

  private async load(client: DynamoDBDocumentClient, schoolId: string, deviceId: string, context: RequestContext): Promise<DeviceRow> {
    const row = await this.dynamoDb.getItem<DeviceRow>(client, context.tenantId, DeviceKeys.device(schoolId, deviceId), true);
    if (!row) throw new NotFoundException({ code: 'DEVICE_NOT_FOUND', message: 'No such device at this school', meta: { deviceId } });
    return row;
  }

  private async versionedPut(client: DynamoDBDocumentClient, context: RequestContext, item: DeviceRow, version: number, event: Parameters<AcademicAuditService['commit']>[3][number]): Promise<void> {
    try {
      await this.audit.commit(client, context, [{ Put: {
        TableName: this.table(), Item: item, ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': version },
      } }], [event]);
    } catch (error) {
      if (failedAt(error, 0)) throw new ConflictException({ code: 'DEVICE_CHANGED', message: 'This device changed meanwhile; read it again and retry', meta: { deviceId: item.deviceId } });
      throw error;
    }
  }

  private every<T>(client: DynamoDBDocumentClient, context: RequestContext, prefix: string): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<T>(client, context.tenantId, prefix, undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    }, 500);
  }

  private key(context: RequestContext, entityKey: string) {
    return { tenantId: context.tenantId, entityKey };
  }

  private table(): string {
    return this.dynamoDb.getTableName();
  }
}

function deviceView(row: DeviceRow): DeviceView {
  const { tenantId: _t, entityKey: _e, entityType: _y, keyHash: _h, ...view } = row;
  return view;
}

function credentialView(row: CredentialRow): CredentialView {
  return { kind: row.kind, value: row.value, personType: row.personType, personId: row.personId, createdAt: row.createdAt, createdBy: row.createdBy };
}
