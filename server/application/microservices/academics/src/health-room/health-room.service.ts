import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { QueryCommand, type DynamoDBDocumentClient, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService, type DataScope } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Guardian } from '../common/entities/student.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import { SystemMessagesService } from '../messaging/system/system-messages.service';
import type {
  CreateHealthVisitInput, FamilyHealthVisit, HealthActor, HealthDay, HealthDayQuery, HealthPresence, HealthPresenceQuery,
  HealthVisit, HealthVisitStatus, HealthVisitSummary, UpdateHealthVisitInput, VoidHealthVisitInput,
  HealthPlace, HealthReading, HealthRoomSetup, SetHealthRoomInput,
} from './health-room.dto';
import { readingGuardians } from '../common/record-access';

/** Write visits, and open one to read why. Anyone not named here or below sees nothing. */
const FULL_ROLES = new Set(['TenantAdmin', 'Nurse']);
/** Who is there, since when and what next. */
const LIMITED_ROLES = new Set(['Principal', 'VicePrincipal']);
/** The day view with reasons. The tenant admin's day opens without them; a reason is one visit further in, and audited. */
const FULL_DAY_ROLES = new Set(['Nurse']);
/** An overnight stay is still open the next morning. */
const OPEN_LOOKBACK_DAYS = 7;
const MAX_SPAN_DAYS = 31;
const FUTURE_SKEW_MS = 5 * 60_000;
const SOURCE = 'health_room.family_told';
const MAX_READINGS = 200;
/** The same value written again this soon is a resend, not a second reading. */
const SAME_READING_MS = 5 * 60_000;

export const HealthKeys = {
  visit: (schoolId: string, visitId: string) => `HEALTH_VISIT#${schoolId}#${visitId}`,
  notice: (schoolId: string, studentId: string, visitId: string) => `HEALTH_NOTICE#${schoolId}#${studentId}#${visitId}`,
  open: (schoolId: string, studentId: string) => `HEALTH_OPEN#${schoolId}#${studentId}`,
  room: (schoolId: string) => `HEALTH_ROOM#${schoolId}`,
  place: (schoolId: string, place: HealthPlace) => `HEALTH_PLACE#${schoolId}#${place.kind}#${place.number}`,
  placePrefix: (schoolId: string) => `HEALTH_PLACE#${schoolId}#`,
  noticePrefix: (schoolId: string, studentId: string) => `HEALTH_NOTICE#${schoolId}#${studentId}#`,
  /** On the school's GSI1 partition, by the school's own day. */
  sort: (date: string, arrivedAt: string, visitId: string) => `HEALTH_VISIT#${date}#${arrivedAt}#${visitId}`,
};

type VisitRow = Pick<HealthVisit, 'visitId' | 'studentId' | 'arrivedAt' | 'leftAt' | 'why' | 'whyNote' | 'temperatureC' | 'done' | 'then' | 'expectedPickupAt' | 'sentBy' | 'recordedBy' | 'family' | 'voided'> & {
  place?: HealthPlace | null;
  readings?: Array<HealthReading & { removed?: { at: string; by: string } }>;
  tenantId: string;
  entityKey: string;
  entityType: 'SICK_BAY_STAY';
  gsi1pk: string;
  gsi1sk: string;
  schoolId: string;
  date: string;
  isActive: boolean;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
  version: number;
};

interface NoticeRow extends FamilyHealthVisit {
  tenantId: string;
  entityKey: string;
  entityType: 'SICK_BAY_STAY_NOTICE';
  schoolId: string;
  voidedAt?: string;
}

type RoomRow = HealthRoomSetup & { tenantId: string; entityKey: string; entityType: 'SICK_BAY_ROOM'; schoolId: string; updatedAt: string; updatedBy: string; version: number };

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];
type StudentRow = { tenantId: string; studentId: string; firstName?: string; lastName?: string; preferredName?: string; currentGradeLevel?: string; primarySchoolId?: string; status?: string; guardians?: Guardian[] };
export type { Caller, StudentRow };
type Caller = { scope: DataScope; role: string; client: DynamoDBDocumentClient };

/**
 * #2384 — health room visits (Ed-Fi extension `ext:SickBayStay`; the data
 * standard has no such entity). Children's health data: the nurse and the
 * tenant admin read and write, and the admin's day view opens without reasons;
 * the principal and vice principal see who, since when and what next; a teacher learns only that a student of theirs is there;
 * a family sees only what the school told it about its own child. Everyone
 * else, a warden included, gets nothing. Every full read and every write is
 * audited. Logs, errors and audit rows carry ids, action and counts only.
 * Off (404 HEALTH_ROOM_DISABLED) until `acadHealthRoom` is on.
 */
@Injectable()
export class HealthRoomService {
  private readonly logger = new Logger(HealthRoomService.name);

  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly identity: IdentityClientService,
    private readonly audit: AcademicAuditService,
    private readonly systemMessages: SystemMessagesService,
  ) {}

  async day(q: HealthDayQuery, context: RequestContext): Promise<HealthDay> {
    const caller = await this.caller(q.schoolId, context, (role) => FULL_ROLES.has(role) || LIMITED_ROLES.has(role));
    const today = await this.today(context);
    const date = q.date ?? today;
    const from = q.from ?? date;
    if (!FULL_ROLES.has(caller.role) && (date !== today || from !== date)) {
      throw new ForbiddenException({ code: 'HEALTH_ROOM_TODAY_ONLY', message: 'This view is for today' });
    }
    if (from > date || from < daysBefore(date, MAX_SPAN_DAYS - 1)) {
      throw new BadRequestException({ code: 'HEALTH_ROOM_DATES', message: `A span runs from one day up to ${MAX_SPAN_DAYS}` });
    }
    const lookback = daysBefore(date, OPEN_LOOKBACK_DAYS);
    const rows = (await this.visits(caller.client, context, q.schoolId, from < lookback ? from : lookback, date))
      .filter((r) => r.date >= from || !r.leftAt);
    const students = await this.students(caller.client, context, rows.map((r) => r.studentId));
    const room = toRoom(await this.dynamoDb.getItem<RoomRow>(caller.client, context.tenantId, HealthKeys.room(q.schoolId), true));
    const open = rows.filter((r) => !r.leftAt);
    const earlier = rows.filter((r) => r.leftAt);
    if (!FULL_DAY_ROLES.has(caller.role)) {
      const summary = (r: VisitRow) => toSummary(r, students);
      return { date, view: 'limited', room, open: open.map(summary), earlier: earlier.map(summary), totalToday: rows.length };
    }
    if (rows.length) {
      await this.audit.commit(caller.client, context, [], [{
        schoolId: q.schoolId, action: 'HEALTH_DAY_OPENED', target: { type: 'health_room', id: q.schoolId },
        after: { date, visitIds: rows.map((r) => r.visitId), studentIds: [...new Set(rows.map((r) => r.studentId))] },
      }]);
    }
    const full = (r: VisitRow) => toVisit(r, students);
    return { date, view: 'full', room, open: open.map(full), earlier: earlier.map(full), totalToday: rows.length };
  }

  /** The room's beds and chairs. A place someone is in cannot be taken away. */
  async setRoom(dto: SetHealthRoomInput, context: RequestContext): Promise<HealthRoomSetup> {
    const { client } = await this.full(dto.schoolId, context);
    const current = await this.dynamoDb.getItem<RoomRow>(client, context.tenantId, HealthKeys.room(dto.schoolId), true);
    const taken = await queryEveryPage<{ entityKey: string }>(async (startKey, limit) => {
      const r = await this.dynamoDb.query<{ entityKey: string }>(client, context.tenantId, HealthKeys.placePrefix(dto.schoolId), undefined, undefined, undefined, limit, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    const gone = taken.some((t) => {
      const [kind, number] = t.entityKey.split('#').slice(2);
      return Number(number) > (kind === 'bed' ? dto.beds : dto.chairs);
    });
    if (gone) throw new ConflictException({ code: 'HEALTH_PLACE_TAKEN', message: 'Someone is in a place you are removing' });
    const row: RoomRow = {
      tenantId: context.tenantId, entityKey: HealthKeys.room(dto.schoolId), entityType: 'SICK_BAY_ROOM', schoolId: dto.schoolId,
      beds: dto.beds, chairs: dto.chairs, location: dto.location ?? null,
      updatedAt: new Date().toISOString(), updatedBy: context.userId, version: (current?.version ?? 0) + 1,
    };
    const Put = current
      ? { TableName: this.dynamoDb.getTableName(), Item: row, ConditionExpression: '#version = :v', ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':v': current.version } }
      : { TableName: this.dynamoDb.getTableName(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' };
    await this.audit.commit(client, context, [{ Put }], [{ schoolId: dto.schoolId, action: 'HEALTH_ROOM_SET', target: { type: 'health_room', id: dto.schoolId }, after: { beds: row.beds, chairs: row.chairs } }]);
    return toRoom(row) as HealthRoomSetup;
  }

  async get(schoolId: string, visitId: string, context: RequestContext): Promise<HealthVisit> {
    const caller = await this.full(schoolId, context);
    const row = await this.row(caller.client, context, schoolId, visitId);
    const students = await this.students(caller.client, context, [row.studentId]);
    await this.audit.commit(caller.client, context, [], [this.event(row, 'HEALTH_VISIT_OPENED')]);
    return toVisit(row, students);
  }

  async create(dto: CreateHealthVisitInput, context: RequestContext): Promise<HealthVisit> {
    const caller = await this.full(dto.schoolId, context);
    const { client } = caller;
    const visitId = dto.idempotencyKey ? idempotentId(context.tenantId, dto.schoolId, context.userId, dto.idempotencyKey) : randomUUID();
    const students = await this.students(client, context, [dto.studentId]);
    this.assertHere(students.get(dto.studentId), dto.schoolId);
    if (dto.idempotencyKey) {
      const first = await this.dynamoDb.getItem<VisitRow>(client, context.tenantId, HealthKeys.visit(dto.schoolId, visitId), true);
      if (first && first.studentId === dto.studentId) {
        await this.audit.commit(client, context, [], [this.event(first, 'HEALTH_VISIT_OPENED')]);
        return toVisit(first, students);
      }
    }
    const arrivedAt = this.when(dto.arrivedAt ?? new Date().toISOString());
    const timezone = await this.identity.getTenantTimezone(context).catch(() => null);
    const date = localIsoDate(timezone ?? null, new Date(arrivedAt));
    const open = await this.dynamoDb.getItem<{ visitId: string }>(client, context.tenantId, HealthKeys.open(dto.schoolId, dto.studentId), true);
    if (open) {
      throw new ConflictException({ code: 'HEALTH_VISIT_ALREADY_OPEN', message: 'This student already has an open visit', meta: { visitId: open.visitId } });
    }
    const now = new Date().toISOString();
    const by = await this.actor(context, caller.scope);
    const row: VisitRow = this.written({
      tenantId: context.tenantId,
      entityKey: HealthKeys.visit(dto.schoolId, visitId),
      entityType: 'SICK_BAY_STAY',
      gsi1pk: GSIKeyBuilder.schoolScope(context.tenantId, dto.schoolId),
      gsi1sk: HealthKeys.sort(date, arrivedAt, visitId),
      visitId, schoolId: dto.schoolId, studentId: dto.studentId, date, arrivedAt, leftAt: null,
      why: null, whyNote: null, temperatureC: null, readings: [], place: null, done: [], then: null, expectedPickupAt: null,
      sentBy: dto.sentByStaffId ? await this.sender(context, dto.schoolId, dto.sentByStaffId) : null,
      recordedBy: by, family: null, voided: null,
      isActive: true, createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1,
    }, dto, now);
    await this.assertPlace(client, context, row);
    return this.save(caller, context, row, 'HEALTH_VISIT_RECORDED', dto.familyMessage, students, [
      { Put: { TableName: this.dynamoDb.getTableName(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      ...this.lock(null, row),
      ...this.placeLock(null, row),
    ]);
  }

  async update(visitId: string, dto: UpdateHealthVisitInput, context: RequestContext): Promise<HealthVisit> {
    const caller = await this.full(dto.schoolId, context);
    const row = await this.row(caller.client, context, dto.schoolId, visitId);
    const students = await this.students(caller.client, context, [row.studentId]);
    this.assertChangeable(row, students.get(row.studentId));
    const now = new Date().toISOString();
    const next = this.written({ ...row, updatedAt: now, updatedBy: context.userId, version: row.version + 1 }, dto, now);
    if (dto.leftAt) {
      next.leftAt = this.when(dto.leftAt);
      if (next.leftAt < row.arrivedAt) throw new BadRequestException({ code: 'HEALTH_VISIT_LEFT_BEFORE_ARRIVED', message: 'A student leaves after arriving' });
    }
    await this.assertPlace(caller.client, context, next, row);
    return this.save(caller, context, next, 'HEALTH_VISIT_UPDATED', dto.familyMessage, students, [this.replace(row, next), ...this.lock(row, next), ...this.placeLock(row, next)]);
  }

  /** A wrong entry is marked wrong with a reason and kept; the family no longer sees it. */
  async voidVisit(visitId: string, dto: VoidHealthVisitInput, context: RequestContext): Promise<HealthVisit> {
    const caller = await this.full(dto.schoolId, context);
    const row = await this.row(caller.client, context, dto.schoolId, visitId);
    const students = await this.students(caller.client, context, [row.studentId]);
    this.assertChangeable(row, students.get(row.studentId));
    const now = new Date().toISOString();
    const next: VisitRow = {
      ...row, voided: { at: now, by: await this.actor(context, caller.scope), reason: dto.reason },
      updatedAt: now, updatedBy: context.userId, version: row.version + 1,
    };
    const items = [this.replace(row, next), ...this.lock(row, next), ...this.placeLock(row, next)];
    if (row.family) {
      const notice = await this.dynamoDb.getItem<NoticeRow>(caller.client, context.tenantId, HealthKeys.notice(dto.schoolId, row.studentId, visitId), true);
      if (notice) items.push({ Put: { TableName: this.dynamoDb.getTableName(), Item: { ...notice, voidedAt: now } } });
    }
    await this.commit(caller.client, context, visitId, items, row, 'HEALTH_VISIT_MARKED_WRONG');
    return toVisit(next, students);
  }

  /** For a classroom's list, today only: who is in the health room and who came back. Never why. */
  async presence(q: HealthPresenceQuery, context: RequestContext): Promise<HealthPresence> {
    const caller = await this.caller(q.schoolId, context, (role) => role === 'Teacher' || FULL_ROLES.has(role) || LIMITED_ROLES.has(role));
    if (caller.role === 'Teacher' && !caller.scope.sectionIds?.includes(q.sectionId)) throw notAllowed();
    const enrolled = await queryEveryPage<SectionEnrollment>(async (startKey, limit) => {
      const r = await this.dynamoDb.query<SectionEnrollment>(caller.client, context.tenantId, `SEC_ENROLL#${q.schoolId}#${q.sectionId}#`, undefined, undefined, undefined, limit, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    const mine = new Set(enrolled.filter((e) => e.isActive !== false).map((e) => e.studentId));
    const date = await this.today(context);
    const rows = (await this.visits(caller.client, context, q.schoolId, daysBefore(date, OPEN_LOOKBACK_DAYS), date))
      .filter((r) => mine.has(r.studentId) && (r.date === date || !r.leftAt));
    return {
      here: rows.filter((r) => !r.leftAt).map((r) => ({ studentId: r.studentId, since: r.arrivedAt })),
      back: rows.filter((r) => r.leftAt && status(r) === 'back_in_class').map((r) => ({ studentId: r.studentId, at: r.leftAt as string })),
    };
  }

  async familyList(studentId: string, context: RequestContext): Promise<{ items: FamilyHealthVisit[] }> {
    const { client, schoolId } = await this.family(studentId, context);
    const rows = await queryEveryPage<NoticeRow>(async (startKey, limit) => {
      const r = await this.dynamoDb.query<NoticeRow>(client, context.tenantId, HealthKeys.noticePrefix(schoolId, studentId), undefined, undefined, undefined, limit, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    return { items: rows.filter((n) => n.studentId === studentId && !n.voidedAt).sort((a, b) => b.toldAt.localeCompare(a.toldAt)).map(toFamily) };
  }

  /** "I've read it". Saying it twice keeps the first time. */
  async acknowledge(visitId: string, studentId: string, context: RequestContext): Promise<FamilyHealthVisit> {
    const { client, schoolId } = await this.family(studentId, context);
    const notice = await this.dynamoDb.getItem<NoticeRow>(client, context.tenantId, HealthKeys.notice(schoolId, studentId, visitId), true);
    if (!notice || notice.studentId !== studentId || notice.voidedAt) throw notFound(visitId);
    if (notice.acknowledgedAt) return toFamily(notice);
    const next: NoticeRow = { ...notice, acknowledgedAt: new Date().toISOString() };
    const table = this.dynamoDb.getTableName();
    const visit = await this.row(client, context, schoolId, visitId);
    if (visit.voided) throw notFound(visitId);
    await this.commit(client, context, visitId, [
      { Put: { TableName: table, Item: next } },
      this.replace(visit, { ...visit, family: visit.family && { ...visit.family, acknowledgedAt: next.acknowledgedAt }, version: visit.version + 1 }),
    ], visit, 'HEALTH_VISIT_FAMILY_ACKNOWLEDGED');
    return toFamily(next);
  }

  private written(row: VisitRow, dto: Omit<UpdateHealthVisitInput, 'schoolId'>, now: string): VisitRow {
    const next: VisitRow = {
      ...row,
      ...(dto.why && { why: dto.why }),
      ...(dto.whyNote && { whyNote: dto.whyNote }),
      ...(dto.place !== undefined && { place: dto.place as HealthPlace | null }),
      ...(dto.done && { done: [...new Set(dto.done)] }),
      ...(dto.then && { then: dto.then }),
      ...(dto.expectedPickupAt && { expectedPickupAt: dto.expectedPickupAt }),
    };
    this.readings(next, dto, now);
    if (dto.then) {
      if (!next.why) throw new BadRequestException({ code: 'HEALTH_VISIT_REASON_REQUIRED', message: 'Say why the student came before what happens next' });
      // Resending the same answer never brings back a student who has left.
      if (dto.then === 'back_to_class') next.leftAt = row.leftAt ?? now;
      else if (dto.then !== row.then) next.leftAt = null;
    }
    return next;
  }

  /** `temperatureC` stays the latest reading still standing. */
  private readings(row: VisitRow, dto: Omit<UpdateHealthVisitInput, 'schoolId'>, now: string): void {
    let list = row.readings ?? [];
    const standing = () => list.filter((r) => !r.removed);
    if (dto.removeReadingAt) {
      const at = Date.parse(dto.removeReadingAt);
      if (!standing().some((r) => Date.parse(r.at) === at)) {
        throw new NotFoundException({ code: 'HEALTH_READING_NOT_FOUND', message: 'No reading at that time' });
      }
      list = list.map((r) => (!r.removed && Date.parse(r.at) === at ? { ...r, removed: { at: now, by: row.updatedBy } } : r));
      row.temperatureC = standing().at(-1)?.temperatureC ?? null;
    }
    if (dto.temperatureC !== undefined) {
      const last = standing().at(-1);
      if (!(last && last.temperatureC === dto.temperatureC && Date.parse(now) - Date.parse(last.at) < SAME_READING_MS)) {
        if (list.length >= MAX_READINGS) throw new BadRequestException({ code: 'HEALTH_READINGS_FULL', message: 'This visit holds no more readings' });
        list = [...list, { at: now, temperatureC: dto.temperatureC }];
      }
      row.temperatureC = dto.temperatureC;
    }
    row.readings = list;
  }

  /** A place must be one the room has, and empty when someone open moves into it. */
  private async assertPlace(client: DynamoDBDocumentClient, context: RequestContext, next: VisitRow, before?: VisitRow): Promise<void> {
    const place = next.place;
    if (!place) return;
    const moved = !before?.place || HealthKeys.place(next.schoolId, before.place) !== HealthKeys.place(next.schoolId, place);
    // Checked again for a student coming back to a place: the room may have changed since.
    if (moved || !next.leftAt) {
      const room = await this.dynamoDb.getItem<RoomRow>(client, context.tenantId, HealthKeys.room(next.schoolId), true);
      if (!room || place.number > (place.kind === 'bed' ? room.beds : room.chairs)) {
        throw new BadRequestException({ code: 'HEALTH_PLACE_UNKNOWN', message: 'The room has no such place' });
      }
    }
    if (next.leftAt) return;
    const holder = await this.dynamoDb.getItem<{ visitId: string }>(client, context.tenantId, HealthKeys.place(next.schoolId, place), true);
    if (holder && holder.visitId !== next.visitId) {
      throw new ConflictException({ code: 'HEALTH_PLACE_TAKEN', message: 'Someone is already there' });
    }
  }

  private placeLock(before: VisitRow | null, after: VisitRow): TransactItem[] {
    const held = (r: VisitRow | null) => (r?.place && !r.leftAt && !r.voided ? HealthKeys.place(r.schoolId, r.place) : null);
    const was = held(before);
    const is = held(after);
    if (was === is) return [];
    const TableName = this.dynamoDb.getTableName();
    return [
      ...(was ? [{ Delete: { TableName, Key: { tenantId: after.tenantId, entityKey: was } } }] : []),
      ...(is ? [{ Put: { TableName, Item: { tenantId: after.tenantId, entityKey: is, entityType: 'SICK_BAY_PLACE', visitId: after.visitId }, ConditionExpression: 'attribute_not_exists(entityKey)' } }] : []),
    ];
  }

  /** The visit, its audit row and, when the family is told for the first time, the words as sent. */
  private async save(caller: Caller, context: RequestContext, row: VisitRow, action: string, message: string | undefined, students: Map<string, StudentRow>, writes: TransactItem[]): Promise<HealthVisit> {
    const items = [...writes];
    const tell = message && !row.family ? message : null;
    if (tell) {
      const toldAt = new Date().toISOString();
      row.family = { toldAt, message: tell, acknowledgedAt: null };
      const notice: NoticeRow = {
        tenantId: context.tenantId,
        entityKey: HealthKeys.notice(row.schoolId, row.studentId, row.visitId),
        entityType: 'SICK_BAY_STAY_NOTICE',
        schoolId: row.schoolId, visitId: row.visitId, studentId: row.studentId, arrivedAt: row.arrivedAt,
        message: tell, toldAt, acknowledgedAt: null,
      };
      items.push({ Put: { TableName: this.dynamoDb.getTableName(), Item: notice, ConditionExpression: 'attribute_not_exists(entityKey)' } });
    }
    await this.commit(caller.client, context, row.visitId, items, row, action);
    if (tell) await this.deliver(context, row, students.get(row.studentId), caller.client);
    return toVisit(row, students);
  }

  /** Taken while a visit is open, so two writers cannot open two for one student. */
  private lock(before: VisitRow | null, after: VisitRow): TransactItem[] {
    const was = !!before && !before.leftAt && !before.voided;
    const is = !after.leftAt && !after.voided;
    if (was === is) return [];
    const TableName = this.dynamoDb.getTableName();
    const entityKey = HealthKeys.open(after.schoolId, after.studentId);
    return is
      ? [{ Put: { TableName, Item: { tenantId: after.tenantId, entityKey, entityType: 'SICK_BAY_OPEN_VISIT', visitId: after.visitId }, ConditionExpression: 'attribute_not_exists(entityKey)' } }]
      : [{ Delete: { TableName, Key: { tenantId: after.tenantId, entityKey } } }];
  }

  private replace(before: VisitRow, after: VisitRow): TransactItem {
    return {
      Put: {
        TableName: this.dynamoDb.getTableName(), Item: after,
        ConditionExpression: '#version = :v', ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':v': before.version },
      },
    };
  }

  private async commit(client: DynamoDBDocumentClient, context: RequestContext, visitId: string, items: TransactItem[], row: VisitRow, action: string): Promise<void> {
    try {
      await this.audit.commit(client, context, items, [this.event(row, action)]);
    } catch (error) {
      if ((error as { name?: string }).name !== 'TransactionCanceledException') throw error;
      throw new ConflictException({ code: 'HEALTH_VISIT_CHANGED', message: 'The visit changed meanwhile; read it again and retry', meta: { visitId } });
    }
    this.logger.log({ action: action.toLowerCase(), visitId });
  }

  private event(row: VisitRow, action: string) {
    return { schoolId: row.schoolId, action, target: { type: 'health_room_visit', id: row.visitId }, after: { studentId: row.studentId } };
  }

  private async deliver(context: RequestContext, row: VisitRow, student: StudentRow | undefined, client: DynamoDBDocumentClient): Promise<void> {
    try {
      const recipients: string[] = [];
      for (const g of readingGuardians(student)) {
        if (!g.userId || g.contactRestricted) continue;
        const link = await this.dynamoDb.getItem(client, context.tenantId, EntityKeyBuilder.guardianLink(g.userId, row.studentId));
        if (link) recipients.push(`guardian:${g.userId}`);
      }
      if (!recipients.length) return;
      await this.systemMessages.send({ tenantId: context.tenantId }, {
        schoolId: row.schoolId, source: SOURCE, dedupeKey: row.visitId, category: 'notice', recipients, studentId: row.studentId,
        title: `A note from school about ${student?.preferredName || student?.firstName || 'your child'}`.slice(0, 120),
        pushTitle: 'A note from school',
        body: 'Open the app to read it.',
        link: `/health-room/${row.visitId}?studentId=${row.studentId}`,
        channels: ['in_app', 'push'],
      });
    } catch (error) {
      this.logger.warn({ action: 'health_room.family_delivery_failed', visitId: row.visitId, error: (error as { name?: string }).name ?? 'unknown' });
    }
  }

  /** The caller at this school, scope resolved first. */
  async caller(schoolId: string, context: RequestContext, allowed: (role: string) => boolean): Promise<Caller> {
    await this.assertOn(context);
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const role = scope.role ?? context.role;
    if (!allowed(role)) throw notAllowed();
    return { scope, role, client: await this.dynamoDb.getClient(context.tenantId, context.jwtToken) };
  }

  full(schoolId: string, context: RequestContext): Promise<Caller> {
    return this.caller(schoolId, context, (role) => FULL_ROLES.has(role));
  }

  /** A live guardian link without a contact restriction, at the child's own school. Anything else is 404. */
  async family(studentId: string, context: RequestContext): Promise<{ client: DynamoDBDocumentClient; schoolId: string }> {
    await this.assertOn(context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const student = await this.dynamoDb.getItem<StudentRow>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    const schoolId = student?.primarySchoolId;
    if (!student || !schoolId) throw studentNotFound(studentId);
    try {
      await this.dataScope.resolveScope(context.userId, schoolId, context);
    } catch (error) {
      if (error instanceof ForbiddenException) throw studentNotFound(studentId);
      throw error;
    }
    const guardian = readingGuardians(student).find((g) => g.userId === context.userId);
    if (!guardian || guardian.contactRestricted) throw studentNotFound(studentId);
    if (!(await this.dynamoDb.getItem(client, context.tenantId, EntityKeyBuilder.guardianLink(context.userId, studentId)))) throw studentNotFound(studentId);
    return { client, schoolId };
  }

  private async assertOn(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadHealthRoom', context.tenantId))) {
      throw new NotFoundException({ code: 'HEALTH_ROOM_DISABLED', message: 'The health room is not turned on for this school' });
    }
  }

  private async row(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, visitId: string): Promise<VisitRow> {
    const row = await this.dynamoDb.getItem<VisitRow>(client, context.tenantId, HealthKeys.visit(schoolId, visitId), true);
    if (!row || row.isActive === false || row.schoolId !== schoolId) throw notFound(visitId);
    return row;
  }

  /** The school's visits from one day to another, oldest first, without those marked wrong. */
  private async visits(client: DynamoDBDocumentClient, context: RequestContext, schoolId: string, from: string, to: string): Promise<VisitRow[]> {
    const rows: VisitRow[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const r = await client.send(new QueryCommand({
        TableName: this.dynamoDb.getTableName(),
        IndexName: 'GSI1',
        KeyConditionExpression: 'gsi1pk = :pk AND gsi1sk BETWEEN :lo AND :hi',
        ExpressionAttributeValues: { ':pk': GSIKeyBuilder.schoolScope(context.tenantId, schoolId), ':lo': `HEALTH_VISIT#${from}`, ':hi': `HEALTH_VISIT#${to}#~` },
        ExclusiveStartKey: startKey,
      }));
      rows.push(...((r.Items ?? []) as VisitRow[]));
      startKey = r.LastEvaluatedKey;
    } while (startKey);
    return rows.filter((r) => r.entityType === 'SICK_BAY_STAY' && r.isActive !== false && !r.voided);
  }

  async students(client: DynamoDBDocumentClient, context: RequestContext, ids: string[]): Promise<Map<string, StudentRow>> {
    const wanted = [...new Set(ids)];
    if (!wanted.length) return new Map();
    const rows = await this.dynamoDb.batchGetItems<StudentRow>(client, wanted.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(id) })));
    return new Map(rows.filter((s) => s.tenantId === context.tenantId).map((s) => [s.studentId, s]));
  }

  assertHere(student: StudentRow | undefined, schoolId: string): void {
    if (!student || student.primarySchoolId !== schoolId || ['inactive', 'graduated', 'transferred', 'withdrawn'].includes(student.status ?? '')) {
      throw new BadRequestException({ code: 'HEALTH_STUDENT_NOT_AT_SCHOOL', message: 'This is not a current student of this school' });
    }
  }

  private assertChangeable(row: VisitRow, student: StudentRow | undefined): void {
    if (row.voided) throw new ConflictException({ code: 'HEALTH_VISIT_VOIDED', message: 'This visit was marked wrong; it is kept as it is', meta: { visitId: row.visitId } });
    this.assertHere(student, row.schoolId);
  }

  private when(iso: string): string {
    const t = Date.parse(iso);
    if (t > Date.now() + FUTURE_SKEW_MS) throw new BadRequestException({ code: 'HEALTH_VISIT_IN_FUTURE', message: 'A visit is written after it happened' });
    return new Date(t).toISOString();
  }

  async today(context: RequestContext): Promise<string> {
    return localIsoDate((await this.identity.getTenantTimezone(context).catch(() => null)) ?? null);
  }

  async actor(context: RequestContext, scope: DataScope): Promise<HealthActor> {
    let staffId = scope.staffId ?? null;
    try {
      if (!staffId) staffId = (await this.identity.getOwnStaffId(context.userId, context)).staffId ?? null;
      const name = staffId ? await this.staffName(context, staffId) : '';
      if (name) return { userId: context.userId, staffId, name };
    } catch {
      this.logger.warn({ action: 'health_room.actor_name_unavailable' });
    }
    return { userId: context.userId, staffId, name: context.role === 'TenantAdmin' ? 'School administrator' : 'School staff' };
  }

  private async sender(context: RequestContext, schoolId: string, staffId: string): Promise<{ staffId: string; name: string }> {
    const staff = await this.identity.getStaffIfExists(staffId, context);
    if (!staff || (staff.primarySchoolId !== schoolId && !staff.schoolAssignments?.some((a) => a.schoolId === schoolId))) {
      throw new BadRequestException({ code: 'HEALTH_SENDER_NOT_AT_SCHOOL', message: 'The sender is not staff of this school' });
    }
    return { staffId, name: [staff.firstName, staff.lastSurname].filter(Boolean).join(' ') || 'School staff' };
  }

  private async staffName(context: RequestContext, staffId: string): Promise<string> {
    const staff = await this.identity.getStaffIfExists(staffId, context);
    return staff ? [staff.firstName, staff.lastSurname].filter(Boolean).join(' ') : '';
  }
}

function status(row: Pick<VisitRow, 'leftAt' | 'then'>): HealthVisitStatus {
  if (row.leftAt) return row.then === 'going_home' ? 'gone_home' : 'back_in_class';
  if (!row.then) return 'not_written';
  return row.then === 'going_home' ? 'waiting_pickup' : 'resting';
}

function toSummary(row: VisitRow, students: Map<string, StudentRow>): HealthVisitSummary {
  const s = students.get(row.studentId);
  const name = [s?.preferredName || s?.firstName, s?.lastName].filter(Boolean).join(' ');
  return { visitId: row.visitId, studentId: row.studentId, studentName: name || 'Student', gradeLevel: s?.currentGradeLevel ?? null, arrivedAt: row.arrivedAt, leftAt: row.leftAt, status: status(row), ...(row.place && !row.leftAt && { place: row.place }) };
}

function toVisit(row: VisitRow, students: Map<string, StudentRow>): HealthVisit {
  return {
    ...toSummary(row, students),
    why: row.why, whyNote: row.whyNote, temperatureC: row.temperatureC ?? null, readings: (row.readings ?? []).filter((r) => !r.removed).map(({ at, temperatureC }) => ({ at, temperatureC })), done: row.done, then: row.then, expectedPickupAt: row.expectedPickupAt,
    sentBy: row.sentBy, recordedBy: row.recordedBy, family: row.family, voided: row.voided,
  };
}

function toRoom(row: RoomRow | null): HealthRoomSetup | null {
  return row ? { beds: row.beds, chairs: row.chairs, location: row.location } : null;
}

function toFamily(n: NoticeRow): FamilyHealthVisit {
  return { visitId: n.visitId, studentId: n.studentId, arrivedAt: n.arrivedAt, message: n.message, toldAt: n.toldAt, acknowledgedAt: n.acknowledgedAt ?? null };
}

function daysBefore(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
}

function idempotentId(tenantId: string, schoolId: string, userId: string, key: string): string {
  const h = createHash('sha256').update(['health_visit', tenantId, schoolId, userId, key].join('\u0000')).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const notAllowed = () => new ForbiddenException({ code: 'HEALTH_ROOM_NOT_ALLOWED', message: 'Your role does not see this' });
const notFound = (visitId: string) => new NotFoundException({ code: 'HEALTH_VISIT_NOT_FOUND', message: 'Visit not found', meta: { visitId } });
const studentNotFound = (studentId: string) => new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'Student not found', meta: { studentId } });
