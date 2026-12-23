import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import type {
  CollectorDto,
  CollectorKind,
  CollectorRequestsResponseDto,
  CollectorStatus,
  CreateCollectorDto,
  CreateCollectorResponseDto,
  CreateNeverHandToDto,
  NeverHandToDto,
  StudentCollectorsResponseDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import { ResidentialWardensService } from '../residential/residential-wardens.service';
import { ResidentialKeys, type ResidencyRow } from '../residential/residential.service';

export interface CollectorRow extends BaseEntity {
  entityType: 'STUDENT_COLLECTOR';
  collectorId: string;
  schoolId: string;
  studentId: string;
  name: string;
  relationship: string;
  kind: CollectorKind;
  validOn?: string;
  status: CollectorStatus;
  otherFamilyStudentId?: string;
  acceptedAt?: string;
  acceptedBy?: string;
  addedBy: { userId: string; name: string; role: string };
  isActive: boolean;
  removedAt?: string;
  removedBy?: string;
  ttl?: number;
}

export interface NeverHandToRow extends BaseEntity {
  entityType: 'STUDENT_NEVER_HAND_TO';
  entryId: string;
  schoolId: string;
  studentId: string;
  name: string;
  note?: string;
  isActive: boolean;
  removedAt?: string;
  removedBy?: string;
}

interface CollectorAskRow {
  entityKey: string;
  studentId: string;
  collectorId: string;
}

/** What the bus crew may see for a rider on a trip day: names and relationships, no contact details. */
export interface RiderCollectors {
  items: CollectorDto[];
  neverHandTo: NeverHandToDto[];
}

export const CollectorKeys = {
  collector: (schoolId: string, studentId: string, collectorId: string) => `COLLECTOR#${schoolId}#${studentId}#${collectorId}`,
  collectorPrefix: (schoolId: string, studentId: string) => `COLLECTOR#${schoolId}#${studentId}#`,
  neverHandTo: (schoolId: string, studentId: string, entryId: string) => `NEVER_HAND_TO#${schoolId}#${studentId}#${entryId}`,
  neverHandToPrefix: (schoolId: string, studentId: string) => `NEVER_HAND_TO#${schoolId}#${studentId}#`,
  /** A pointer under the other family's child, so that family can find the entries waiting for it. */
  ask: (schoolId: string, otherStudentId: string, collectorId: string) => `COLLECTOR_ASK#${schoolId}#${otherStudentId}#${collectorId}`,
  askPrefix: (schoolId: string, otherStudentId: string) => `COLLECTOR_ASK#${schoolId}#${otherStudentId}#`,
};

/** Whole-school administration: the same leaders the residential gate admits. */
const ADMIN_ROLES = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);
/** A guardian may add a today-only collector for a day this far ahead at most. */
const TODAY_ONLY_DAYS_AHEAD = 30;
/** Today-only rows stay readable for the audit trail this long after their day, then DynamoDB removes them. */
const TTL_DAYS_AFTER = 2;

type CallerKind = 'guardian' | 'admin' | 'warden';
interface Caller { kind: CallerKind; role: string }

/**
 * #2431 — who may collect a student, and who must never be handed the student.
 * A guardian reads their own child and adds today-only collectors; the school
 * administration reads the whole school and keeps the standing list and the
 * never-hand-to list; a warden reads the boarders of their residences. The bus
 * crew reads riders through `listCollectorsForRiders`. No read carries a phone
 * number or an email. A student who is not the caller's is 404. Off (404)
 * until `acadCollectors` is on.
 */
@Injectable()
export class CollectorsService {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly identityClient: IdentityClientService,
    private readonly wardens: ResidentialWardensService,
    private readonly audit: AcademicAuditService,
  ) {}

  async list(schoolId: string, studentId: string, context: RequestContext): Promise<StudentCollectorsResponseDto> {
    await this.assertOn(context);
    await this.callerFor(schoolId, studentId, context);
    const client = await this.client(context);
    const student = await this.student(client, schoolId, studentId, context);
    const today = await this.today(context);
    const rows = await this.collectorRows(client, schoolId, studentId, context);
    return {
      studentId,
      items: [...guardianCollectors(student), ...rows.filter((r) => counts(r, today)).map(toDto)],
      neverHandTo: (await this.neverHandToRows(client, schoolId, studentId, context)).map(toNeverDto),
    };
  }

  async add(schoolId: string, studentId: string, dto: CreateCollectorDto, context: RequestContext): Promise<CreateCollectorResponseDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, studentId, context);
    if (caller.kind === 'warden') throw notAllowed('Only a guardian or the school administration can add a collector');
    if (dto.kind === 'standing' && caller.kind !== 'admin') {
      throw notAllowed('A guardian adds collectors for one day; the school office keeps the standing list');
    }
    const client = await this.client(context);
    const student = await this.student(client, schoolId, studentId, context);
    const today = await this.today(context);

    let validOn: string | undefined;
    if (dto.kind === 'todayOnly') {
      validOn = dto.validOn ?? today;
      if (validOn < today || validOn > addDays(today, TODAY_ONLY_DAYS_AHEAD)) {
        throw new BadRequestException({ code: 'COLLECTOR_DAY_OUT_OF_RANGE', message: `A one-day collector is for today or a day up to ${TODAY_ONLY_DAYS_AHEAD} days ahead`, meta: { today } });
      }
    }
    if (dto.otherFamilyStudentId) {
      if (dto.otherFamilyStudentId === studentId) throw new BadRequestException({ code: 'COLLECTOR_SAME_FAMILY', message: 'Name the other family by their own child' });
      await this.student(client, schoolId, dto.otherFamilyStudentId, context);
    }

    const existing = await this.collectorRows(client, schoolId, studentId, context);
    const earlierChoices = validOn
      ? existing.filter((r) => r.kind === 'todayOnly' && r.validOn === validOn && r.addedBy.userId !== context.userId)
      : [];

    const now = new Date().toISOString();
    const collectorId = randomUUID();
    const row: CollectorRow = {
      tenantId: context.tenantId,
      entityKey: CollectorKeys.collector(schoolId, studentId, collectorId),
      entityType: 'STUDENT_COLLECTOR',
      collectorId,
      schoolId,
      studentId,
      name: dto.name,
      relationship: dto.relationship,
      kind: dto.kind,
      ...(validOn ? { validOn, ttl: epochSeconds(addDays(validOn, TTL_DAYS_AFTER)) } : {}),
      status: dto.otherFamilyStudentId ? 'awaitingAcceptance' : 'active',
      ...(dto.otherFamilyStudentId ? { otherFamilyStudentId: dto.otherFamilyStudentId } : {}),
      addedBy: { userId: context.userId, name: await this.callerName(caller, student, context), role: caller.kind === 'guardian' ? 'Guardian' : caller.role },
      isActive: true,
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    };
    const table = this.dynamoDb.getTableName();
    const items: Parameters<AcademicAuditService['commit']>[2] = [{ Put: { TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } }];
    if (dto.otherFamilyStudentId) {
      items.push({
        Put: {
          TableName: table,
          Item: {
            tenantId: context.tenantId,
            entityKey: CollectorKeys.ask(schoolId, dto.otherFamilyStudentId, collectorId),
            entityType: 'STUDENT_COLLECTOR_ASK',
            schoolId, studentId, collectorId,
            ...(row.ttl ? { ttl: row.ttl } : {}),
            createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1,
          },
          ConditionExpression: 'attribute_not_exists(entityKey)',
        },
      });
    }
    await this.audit.commit(client, context, items, [{
      schoolId,
      action: 'STUDENT_COLLECTOR_ADDED',
      target: { type: 'student_collector', id: collectorId },
      after: { studentId, kind: row.kind, validOn: row.validOn, status: row.status, otherFamilyStudentId: row.otherFamilyStudentId, earlierChoiceIds: earlierChoices.map((c) => c.collectorId) },
      ...(row.ttl ? { ttl: row.ttl } : {}),
    }]);
    return { collector: toDto(row), earlierChoices: earlierChoices.map(toDto) };
  }

  /** A guardian of the other family's child (or the administration) accepts an entry that names that family. */
  async accept(schoolId: string, studentId: string, collectorId: string, context: RequestContext): Promise<CollectorDto> {
    await this.assertOn(context);
    const client = await this.client(context);
    const row = await this.dynamoDb.getItem<CollectorRow>(client, context.tenantId, CollectorKeys.collector(schoolId, studentId, collectorId));
    if (!row || row.isActive === false || !row.otherFamilyStudentId) throw collectorNotFound(collectorId);
    const caller = await this.callerFor(schoolId, row.otherFamilyStudentId, context).catch(() => null);
    if (!caller || caller.kind === 'warden') throw collectorNotFound(collectorId);
    if (row.status === 'active') return toDto(row);
    const today = await this.today(context);
    if (!counts(row, today)) throw new ConflictException({ code: 'COLLECTOR_DAY_PASSED', message: 'The day this collector was for has passed' });

    const now = new Date().toISOString();
    const table = this.dynamoDb.getTableName();
    await this.audit.commit(client, context, [{
      Update: {
        TableName: table,
        Key: { tenantId: context.tenantId, entityKey: row.entityKey },
        UpdateExpression: 'SET #status = :active, acceptedAt = :now, acceptedBy = :by, updatedAt = :now, updatedBy = :by, #version = #version + :inc',
        ConditionExpression: '#status = :awaiting AND isActive = :live',
        ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
        ExpressionAttributeValues: { ':active': 'active', ':awaiting': 'awaitingAcceptance', ':live': true, ':now': now, ':by': context.userId, ':inc': 1 },
      },
    }, {
      Delete: { TableName: table, Key: { tenantId: context.tenantId, entityKey: CollectorKeys.ask(schoolId, row.otherFamilyStudentId, collectorId) } },
    }], [{
      schoolId,
      action: 'STUDENT_COLLECTOR_ACCEPTED',
      target: { type: 'student_collector', id: collectorId },
      before: { status: row.status },
      after: { status: 'active', studentId },
      ...(row.ttl ? { ttl: row.ttl } : {}),
    }]);
    return toDto({ ...row, status: 'active', acceptedAt: now, acceptedBy: context.userId });
  }

  async remove(schoolId: string, studentId: string, collectorId: string, context: RequestContext): Promise<void> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, studentId, context);
    if (caller.kind === 'warden') throw notAllowed('Only a guardian or the school administration can remove a collector');
    const client = await this.client(context);
    const row = await this.dynamoDb.getItem<CollectorRow>(client, context.tenantId, CollectorKeys.collector(schoolId, studentId, collectorId));
    if (!row || row.isActive === false) throw collectorNotFound(collectorId);
    if (row.kind === 'standing' && caller.kind !== 'admin') throw notAllowed('Only the school office changes the standing list');

    const now = new Date().toISOString();
    const table = this.dynamoDb.getTableName();
    const items: Parameters<AcademicAuditService['commit']>[2] = [{
      Update: {
        TableName: table,
        Key: { tenantId: context.tenantId, entityKey: row.entityKey },
        UpdateExpression: 'SET isActive = :off, removedAt = :now, removedBy = :by, updatedAt = :now, updatedBy = :by, #version = #version + :inc',
        ConditionExpression: 'isActive = :live',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':off': false, ':live': true, ':now': now, ':by': context.userId, ':inc': 1 },
      },
    }];
    if (row.otherFamilyStudentId && row.status === 'awaitingAcceptance') {
      items.push({ Delete: { TableName: table, Key: { tenantId: context.tenantId, entityKey: CollectorKeys.ask(schoolId, row.otherFamilyStudentId, collectorId) } } });
    }
    await this.audit.commit(client, context, items, [{
      schoolId,
      action: 'STUDENT_COLLECTOR_REMOVED',
      target: { type: 'student_collector', id: collectorId },
      before: { studentId, kind: row.kind, validOn: row.validOn, status: row.status },
      ...(row.ttl ? { ttl: row.ttl } : {}),
    }]);
  }

  async addNeverHandTo(schoolId: string, studentId: string, dto: CreateNeverHandToDto, context: RequestContext): Promise<NeverHandToDto> {
    await this.assertOn(context);
    await this.assertAdmin(schoolId, studentId, context);
    const client = await this.client(context);
    await this.student(client, schoolId, studentId, context);
    const now = new Date().toISOString();
    const entryId = randomUUID();
    const row: NeverHandToRow = {
      tenantId: context.tenantId,
      entityKey: CollectorKeys.neverHandTo(schoolId, studentId, entryId),
      entityType: 'STUDENT_NEVER_HAND_TO',
      entryId, schoolId, studentId,
      name: dto.name,
      ...(dto.note ? { note: dto.note } : {}),
      isActive: true,
      createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1,
    };
    await this.audit.commit(client, context, [{ Put: { TableName: this.dynamoDb.getTableName(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } }], [{
      schoolId, action: 'STUDENT_NEVER_HAND_TO_ADDED', target: { type: 'student_never_hand_to', id: entryId }, after: { studentId },
    }]);
    return toNeverDto(row);
  }

  async removeNeverHandTo(schoolId: string, studentId: string, entryId: string, context: RequestContext): Promise<void> {
    await this.assertOn(context);
    await this.assertAdmin(schoolId, studentId, context);
    const client = await this.client(context);
    const row = await this.dynamoDb.getItem<NeverHandToRow>(client, context.tenantId, CollectorKeys.neverHandTo(schoolId, studentId, entryId));
    if (!row || row.isActive === false) throw new NotFoundException({ code: 'NEVER_HAND_TO_NOT_FOUND', message: 'No such entry', meta: { entryId } });
    const now = new Date().toISOString();
    await this.audit.commit(client, context, [{
      Update: {
        TableName: this.dynamoDb.getTableName(),
        Key: { tenantId: context.tenantId, entityKey: row.entityKey },
        UpdateExpression: 'SET isActive = :off, removedAt = :now, removedBy = :by, updatedAt = :now, updatedBy = :by, #version = #version + :inc',
        ConditionExpression: 'isActive = :live',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':off': false, ':live': true, ':now': now, ':by': context.userId, ':inc': 1 },
      },
    }], [{
      schoolId, action: 'STUDENT_NEVER_HAND_TO_REMOVED', target: { type: 'student_never_hand_to', id: entryId }, before: { studentId, name: row.name },
    }]);
  }

  /** Entries on other students that name this student's family and still wait for its acceptance. */
  async requests(schoolId: string, studentId: string, context: RequestContext): Promise<CollectorRequestsResponseDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, studentId, context);
    if (caller.kind === 'warden') throw notAllowed('Only a guardian or the school administration can see these requests');
    const client = await this.client(context);
    const today = await this.today(context);
    const asks = await this.rows<CollectorAskRow>(client, context, CollectorKeys.askPrefix(schoolId, studentId));
    const items: CollectorRequestsResponseDto['items'] = [];
    for (const ask of asks) {
      const row = await this.dynamoDb.getItem<CollectorRow>(client, context.tenantId, CollectorKeys.collector(schoolId, ask.studentId, ask.collectorId));
      if (!row || row.otherFamilyStudentId !== studentId || row.status !== 'awaitingAcceptance' || !counts(row, today)) continue;
      const child = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(ask.studentId));
      if (!child) continue;
      items.push({ studentId: ask.studentId, studentFirstName: child.firstName, collector: toDto(row) });
    }
    return { items };
  }

  /**
   * For the bus crew's trip view: the collectors who count on `date` and the
   * never-hand-to list for each rider. The caller (my-trips) has already
   * decided the crew member works the trip; nothing here is a contact detail.
   * Empty while the flag is off.
   */
  async listCollectorsForRiders(schoolId: string, studentIds: string[], date: string, context: RequestContext): Promise<Record<string, RiderCollectors>> {
    if (!(await academicFlagOn('acadCollectors', context.tenantId))) return {};
    const client = await this.client(context);
    const out: Record<string, RiderCollectors> = {};
    await Promise.all([...new Set(studentIds)].map(async (studentId) => {
      const [student, rows, never] = await Promise.all([
        this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId)),
        this.collectorRows(client, schoolId, studentId, context),
        this.neverHandToRows(client, schoolId, studentId, context),
      ]);
      out[studentId] = {
        items: [...guardianCollectors(student ?? undefined), ...rows.filter((r) => r.status === 'active' && counts(r, date, true)).map(toDto)],
        neverHandTo: never.map(toNeverDto),
      };
    }));
    return out;
  }

  private async callerFor(schoolId: string, studentId: string, context: RequestContext): Promise<Caller> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const role = scope.role ?? context.role;
    if (role === 'Parent') {
      if (await this.dataScope.checkStudentInScope(scope, studentId, context)) return { kind: 'guardian', role };
      throw studentNotFound(studentId);
    }
    if (role && ADMIN_ROLES.has(role) && scope.type === 'school') {
      if (await this.dataScope.checkStudentInScope(scope, studentId, context)) return { kind: 'admin', role };
      throw studentNotFound(studentId);
    }
    const kept = await this.wardens.wardenOf(context, schoolId);
    if (kept.size && (await this.boardsIn(schoolId, studentId, kept, context))) return { kind: 'warden', role: role ?? 'Staff' };
    throw studentNotFound(studentId);
  }

  private async assertAdmin(schoolId: string, studentId: string, context: RequestContext): Promise<void> {
    const caller = await this.callerFor(schoolId, studentId, context);
    if (caller.kind !== 'admin') throw notAllowed('Only the school administration keeps the never-hand-to list');
  }

  /** The student's live stay is in one of the residences the warden keeps. */
  private async boardsIn(schoolId: string, studentId: string, residenceIds: Set<string>, context: RequestContext): Promise<boolean> {
    const client = await this.client(context);
    const stay = await this.dynamoDb.getItem<{ schoolId: string; residencyId: string }>(client, context.tenantId, ResidentialKeys.studentStay(studentId));
    if (!stay || stay.schoolId !== schoolId) return false;
    const residency = await this.dynamoDb.getItem<ResidencyRow>(client, context.tenantId, ResidentialKeys.residency(schoolId, stay.residencyId));
    return !!residency && residenceIds.has(residency.residenceId);
  }

  private async student(client: DynamoDBDocumentClient, schoolId: string, studentId: string, context: RequestContext): Promise<Student> {
    const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    if (!student || student.status === 'inactive' || student.primarySchoolId !== schoolId) throw studentNotFound(studentId);
    return student;
  }

  private async callerName(caller: Caller, student: Student, context: RequestContext): Promise<string> {
    if (caller.kind === 'guardian') {
      const own = student.guardians?.find((g) => g.userId === context.userId);
      return own ? `${own.firstName} ${own.lastName}`.trim() : 'Guardian';
    }
    try {
      const { staffId } = await this.identityClient.getOwnStaffId(context.userId, context);
      const staff = staffId ? await this.identityClient.getStaffIfExists(staffId, context) : null;
      if (staff) return `${staff.firstName} ${staff.lastSurname}`.trim();
    } catch {
      // A missing name is not a reason to refuse the change.
    }
    return 'School office';
  }

  private collectorRows(client: DynamoDBDocumentClient, schoolId: string, studentId: string, context: RequestContext): Promise<CollectorRow[]> {
    return this.rows<CollectorRow>(client, context, CollectorKeys.collectorPrefix(schoolId, studentId)).then((rs) => rs.filter((r) => r.isActive !== false));
  }

  private neverHandToRows(client: DynamoDBDocumentClient, schoolId: string, studentId: string, context: RequestContext): Promise<NeverHandToRow[]> {
    return this.rows<NeverHandToRow>(client, context, CollectorKeys.neverHandToPrefix(schoolId, studentId)).then((rs) => rs.filter((r) => r.isActive !== false));
  }

  private rows<T>(client: DynamoDBDocumentClient, context: RequestContext, prefix: string): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.dynamoDb.query<T>(client, context.tenantId, prefix, undefined, undefined, undefined, limit, startKey);
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }

  private client(context: RequestContext): Promise<DynamoDBDocumentClient> {
    return this.dynamoDb.getClient(context.tenantId, context.jwtToken);
  }

  private async assertOn(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadCollectors', context.tenantId))) {
      throw new NotFoundException({ code: 'COLLECTORS_DISABLED', message: 'Collectors are not turned on for this school' });
    }
  }

  private async today(context: RequestContext): Promise<string> {
    return localIsoDate(await this.identityClient.getTenantTimezone(context));
  }
}

/** A standing entry always counts; a today-only entry counts on its day (and, unless `exact`, on the days before it). */
function counts(row: CollectorRow, date: string, exact = false): boolean {
  if (row.kind === 'standing') return true;
  if (!row.validOn) return false;
  return exact ? row.validOn === date : row.validOn >= date;
}

/** Guardians on the student's record marked as able to collect, without their contact details. */
function guardianCollectors(student: Student | undefined): CollectorDto[] {
  if (!student) return [];
  return (student.guardians ?? []).filter((g) => g.canPickup).map((g) => ({
    collectorId: g.guardianId,
    name: `${g.firstName} ${g.lastName}`.trim(),
    relationship: g.relationship,
    kind: 'standing',
    source: 'guardian',
    status: 'active',
    addedBy: { name: 'Student record', role: 'Record' },
    addedAt: student.createdAt,
  }));
}

function toDto(r: CollectorRow): CollectorDto {
  return {
    collectorId: r.collectorId,
    name: r.name,
    relationship: r.relationship,
    kind: r.kind,
    source: 'added',
    ...(r.validOn ? { validOn: r.validOn } : {}),
    status: r.status,
    ...(r.otherFamilyStudentId ? { otherFamilyStudentId: r.otherFamilyStudentId } : {}),
    ...(r.acceptedAt ? { acceptedAt: r.acceptedAt } : {}),
    addedBy: { name: r.addedBy.name, role: r.addedBy.role },
    addedAt: r.createdAt,
  };
}

function toNeverDto(r: NeverHandToRow): NeverHandToDto {
  return { entryId: r.entryId, name: r.name, ...(r.note ? { note: r.note } : {}) };
}

function studentNotFound(studentId: string): NotFoundException {
  return new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'Student not found', meta: { studentId } });
}

function collectorNotFound(collectorId: string): NotFoundException {
  return new NotFoundException({ code: 'COLLECTOR_NOT_FOUND', message: 'No such collector', meta: { collectorId } });
}

function notAllowed(message: string): ForbiddenException {
  return new ForbiddenException({ code: 'COLLECTOR_CHANGE_NOT_ALLOWED', message });
}

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function epochSeconds(date: string): number {
  return Math.floor(Date.parse(`${date}T00:00:00Z`) / 1000);
}
