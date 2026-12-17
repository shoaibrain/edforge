import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey, forEachQueryPage, localIsoDate, queryEveryPage } from '@app/common-utils';
import {
  PTM_MAX_SLOTS_PER_CALL,
  type BookPtmSlotDto,
  type CreatePtmDto,
  type CreatePtmSlotsDto,
  type PtmListDto,
  type PtmListQueryDto,
  type PtmOutcome,
  type PtmResponseDto,
  type PtmSlotListDto,
  type PtmSlotResponseDto,
  type PtmStatus,
  type UpdatePtmDto,
  type UpdatePtmSlotDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService, type DataScope } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, GSIKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import type { SectionEnrollment } from '../common/entities/section-enrollment.entity';
import type { CourseSection } from '../common/entities/course.entity';
import { staffOnDate } from '../sections/section-staff';

export interface PtmEntity extends BaseEntity {
  entityType: 'PTM';
  gsi1pk: string;
  gsi1sk: string;
  ptmId: string;
  schoolId: string;
  title: string;
  date: string;
  notes?: string;
  gradeLevels?: string[];
  sectionIds?: string[];
  status: PtmStatus;
  isActive: boolean;
}

export interface PtmSlotEntity extends BaseEntity {
  entityType: 'PTM_SLOT';
  ptmId: string;
  schoolId: string;
  teacherUserId: string;
  /** The teacher's staff record when identity links one; families' own-teacher check needs it. */
  teacherStaffId?: string;
  startTime: string;
  endTime: string;
  location?: string;
  bookedStudentId?: string;
  bookedBy?: string;
  bookedAt?: string;
  outcome?: PtmOutcome;
  minutes?: string;
  minutesBy?: string;
}

/** Roles that set up meeting days, open slots for any teacher, and see and change every booking. */
const MANAGER_ROLES = new Set(['TenantAdmin', 'Principal', 'VicePrincipal', 'Staff']);
const LIST_BACK_DAYS = 90;
const MAX_PAGES = 10;
const USER_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SLOT_ID = /^([A-Za-z0-9_-]{1,128})~([01]\d|2[0-3])([0-5]\d)$/;

type Caller =
  | { kind: 'manager' | 'teacher' | 'staff'; scope: DataScope }
  | { kind: 'family'; scope: DataScope; guardian: boolean; studentIds: string[] };

/**
 * #1779 — parent-teacher meetings. A manager sets a meeting day (optionally
 * only for some grades or classrooms), teachers open time slots, a guardian
 * books one slot per teacher for a linked child, and the teacher records the
 * outcome and minutes. Minutes stay with the school. A meeting or student the
 * caller may not see is 404. Off (404) until `acadPtm` is on.
 */
@Injectable()
export class PtmService {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly identityClient: IdentityClientService,
    private readonly audit: AcademicAuditService,
  ) {}

  async create(schoolId: string, dto: CreatePtmDto, context: RequestContext): Promise<PtmResponseDto> {
    await this.assertOn(context);
    await this.requireManager(schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const now = new Date().toISOString();
    const ptmId = randomUUID();
    const row: PtmEntity = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.ptm(schoolId, ptmId),
      entityType: 'PTM',
      gsi1pk: GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
      gsi1sk: GSIKeyBuilder.entitySort('PTM', `${dto.date}#${ptmId}`),
      ptmId,
      schoolId,
      title: dto.title,
      date: dto.date,
      ...(dto.notes && { notes: dto.notes }),
      ...(dto.gradeLevels && { gradeLevels: dto.gradeLevels }),
      ...(dto.sectionIds && { sectionIds: dto.sectionIds }),
      status: dto.open ? 'open' : 'draft',
      isActive: true,
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    };
    await this.audit.commit(client, context, [{ Put: { TableName: this.dynamoDb.getTableName(), Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } }], [{
      schoolId, action: 'PTM_CREATED', target: { type: 'ptm', id: ptmId }, after: { title: row.title, date: row.date, status: row.status },
    }]);
    return toDto(row);
  }

  async update(schoolId: string, ptmId: string, dto: UpdatePtmDto, context: RequestContext): Promise<PtmResponseDto> {
    await this.assertOn(context);
    await this.requireManager(schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const ptm = await this.load(client, schoolId, ptmId, context);
    let status = ptm.status;
    if (dto.action === 'open') {
      if (status === 'open') throw statusConflict(ptmId, status, 'open');
      status = 'open';
    } else if (dto.action === 'close') {
      if (status !== 'open') throw statusConflict(ptmId, status, 'closed');
      status = 'closed';
    }
    const now = new Date().toISOString();
    const next: PtmEntity = { ...ptm, status, updatedAt: now, updatedBy: context.userId, version: ptm.version + 1 };
    if (dto.title !== undefined) next.title = dto.title;
    if (dto.date !== undefined) next.date = dto.date;
    if (dto.notes !== undefined) setOrDrop(next, 'notes', dto.notes);
    if (dto.gradeLevels !== undefined) setOrDrop(next, 'gradeLevels', dto.gradeLevels);
    if (dto.sectionIds !== undefined) setOrDrop(next, 'sectionIds', dto.sectionIds);
    next.gsi1sk = GSIKeyBuilder.entitySort('PTM', `${next.date}#${ptmId}`);
    const action = dto.action === 'open' ? 'PTM_OPENED' : dto.action === 'close' ? 'PTM_CLOSED' : 'PTM_UPDATED';
    try {
      await this.audit.commit(client, context, [{
        Put: {
          TableName: this.dynamoDb.getTableName(),
          Item: next,
          ConditionExpression: 'attribute_exists(entityKey) AND #version = :v',
          ExpressionAttributeNames: { '#version': 'version' },
          ExpressionAttributeValues: { ':v': dto.version },
        },
      }], [{ schoolId, action, target: { type: 'ptm', id: ptmId }, before: { title: ptm.title, date: ptm.date, status: ptm.status }, after: { title: next.title, date: next.date, status: next.status } }]);
    } catch (error) {
      throw changed(error, 'PTM_CHANGED', { ptmId });
    }
    return toDto(next);
  }

  /** Meetings from `from` (90 days back by default), soonest first. Families see only open or closed ones meant for a linked child. */
  async list(query: PtmListQueryDto, context: RequestContext): Promise<PtmListDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(query.schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const today = await this.today(context);
    const from = query.from ?? addDays(today, -LIST_BACK_DAYS);
    const rows: PtmEntity[] = [];
    let pages = 0;
    let partial = false as boolean;
    await forEachQueryPage<PtmEntity>(async (startKey, pageSize) => {
      const r = await client.send(new QueryCommand({
        TableName: this.dynamoDb.getTableName(),
        IndexName: 'GSI1',
        KeyConditionExpression: 'gsi1pk = :pk AND gsi1sk BETWEEN :lo AND :hi',
        ExpressionAttributeValues: {
          ':pk': GSIKeyBuilder.schoolScope(context.tenantId, query.schoolId),
          ':lo': GSIKeyBuilder.entitySort('PTM', from),
          ':hi': GSIKeyBuilder.entitySort('PTM', '~'),
        },
        Limit: pageSize,
        ExclusiveStartKey: startKey,
      }));
      return { items: (r.Items ?? []) as PtmEntity[], lastEvaluatedKey: r.LastEvaluatedKey };
    }, (page) => {
      rows.push(...page);
      if (++pages < MAX_PAGES) return true;
      partial = true;
      return false;
    }, 200);
    const live = rows.filter((p) => p.entityType === 'PTM' && p.isActive !== false && p.schoolId === query.schoolId);
    let visible = live;
    if (caller.kind !== 'manager') visible = visible.filter((p) => p.status !== 'draft');
    if (caller.kind === 'family') {
      const reach = live.some((p) => p.gradeLevels || p.sectionIds) ? await this.familyReach(client, caller.studentIds, query.schoolId, context, today) : undefined;
      visible = visible.filter((p) => familyStudentsFor(p, caller.studentIds, reach).length > 0);
    }
    return { items: visible.map(toDto), ...(partial && { partial: true }) };
  }

  async get(schoolId: string, ptmId: string, context: RequestContext): Promise<PtmResponseDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const ptm = await this.load(client, schoolId, ptmId, context);
    await this.assertVisible(client, caller, ptm, context);
    return toDto(ptm);
  }

  /** Opens back-to-back slots from `from` to `to` for a teacher: the caller, or anyone when a manager asks. */
  async createSlots(schoolId: string, ptmId: string, dto: CreatePtmSlotsDto, context: RequestContext): Promise<PtmSlotListDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, context);
    const teacherUserId = dto.teacherUserId ?? context.userId;
    if (caller.kind !== 'manager' && !(caller.kind === 'teacher' && teacherUserId === context.userId)) {
      throw new ForbiddenException({ code: 'PTM_SLOTS_NOT_ALLOWED', message: 'Teachers open their own slots; school leaders and office staff can open slots for anyone' });
    }
    if (!USER_ID.test(teacherUserId)) throw new BadRequestException({ code: 'PTM_TEACHER_INVALID', message: 'Not a valid user id' });
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const ptm = await this.load(client, schoolId, ptmId, context);
    if (ptm.status === 'closed') throw statusConflict(ptmId, ptm.status, 'given new slots');
    const teacherStaffId = await this.slotStaffLink(schoolId, teacherUserId, dto.teacherStaffId, caller, context);

    const starts: Array<[string, string]> = [];
    for (let t = toMinutes(dto.from); t + dto.slotMinutes <= toMinutes(dto.to); t += dto.slotMinutes) starts.push([toTime(t), toTime(t + dto.slotMinutes)]);
    if (starts.length === 0) throw new BadRequestException({ code: 'PTM_NO_SLOTS', message: 'The time range is shorter than one slot' });
    if (starts.length > PTM_MAX_SLOTS_PER_CALL) {
      throw new BadRequestException({ code: 'PTM_TOO_MANY_SLOTS', message: `Open at most ${PTM_MAX_SLOTS_PER_CALL} slots at a time`, meta: { slots: starts.length } });
    }
    const now = new Date().toISOString();
    const rows: PtmSlotEntity[] = starts.map(([startTime, endTime]) => ({
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.ptmSlot(schoolId, ptmId, teacherUserId, startTime),
      entityType: 'PTM_SLOT',
      ptmId,
      schoolId,
      teacherUserId,
      ...(teacherStaffId && { teacherStaffId }),
      startTime,
      endTime,
      ...(dto.location && { location: dto.location }),
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    }));
    // At most 48 slots and one audit row: one transaction, so a clash with an existing slot writes none.
    try {
      await this.audit.commit(client, context, rows.map((Item) => ({ Put: { TableName: this.dynamoDb.getTableName(), Item, ConditionExpression: 'attribute_not_exists(entityKey)' } })), [{
        schoolId, action: 'PTM_SLOTS_OPENED', target: { type: 'ptm', id: ptmId }, after: { teacherUserId, from: dto.from, to: dto.to, slotMinutes: dto.slotMinutes, slots: rows.length },
      }]);
    } catch (error) {
      throw changed(error, 'PTM_SLOT_EXISTS', { ptmId, teacherUserId }, 'Some of these slots are already open for this teacher');
    }
    return { items: rows.map((s) => slotDto(s, caller, context)) };
  }

  async listSlots(schoolId: string, ptmId: string, teacherUserId: string | undefined, context: RequestContext): Promise<PtmSlotListDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const ptm = await this.load(client, schoolId, ptmId, context);
    await this.assertVisible(client, caller, ptm, context);
    const rows = await queryEveryPage<PtmSlotEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<PtmSlotEntity>(client, context.tenantId, EntityKeyBuilder.ptmSlotPrefix(schoolId, ptmId, teacherUserId), undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    const teachers = caller.kind === 'family' && (await this.ownTeachersOn(context))
      ? await this.childTeachers(client, caller.studentIds, schoolId, context, await this.today(context))
      : undefined;
    const items = rows
      .filter((s) => s.entityType === 'PTM_SLOT' && (!teachers || (!!s.teacherStaffId && teachers.has(s.teacherStaffId))))
      .sort((a, b) => a.teacherUserId.localeCompare(b.teacherUserId) || a.startTime.localeCompare(b.startTime))
      .map((s) => slotDto(s, caller, context));
    return { items };
  }

  /** A guardian books for a linked child, or the school for any of its students; one slot per teacher per child. */
  async book(schoolId: string, ptmId: string, slotId: string, dto: BookPtmSlotDto, context: RequestContext): Promise<PtmSlotResponseDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, context);
    if (!(caller.kind === 'manager' || (caller.kind === 'family' && caller.guardian))) {
      throw new ForbiddenException({ code: 'PTM_BOOK_NOT_ALLOWED', message: 'A guardian or the school office books meeting slots' });
    }
    if (!(await this.dataScope.checkStudentInScope(caller.scope, dto.studentId, context))) throw studentNotFound(dto.studentId);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const ptm = await this.load(client, schoolId, ptmId, context);
    const today = await this.today(context);
    if (caller.kind === 'family') {
      await this.assertVisible(client, caller, ptm, context);
      const reach = ptm.gradeLevels || ptm.sectionIds ? await this.familyReach(client, [dto.studentId], schoolId, context, today) : undefined;
      if (familyStudentsFor(ptm, [dto.studentId], reach).length === 0) {
        throw new ForbiddenException({ code: 'PTM_NOT_FOR_STUDENT', message: 'This meeting day is not for this student\'s grade or classroom' });
      }
    } else {
      const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(dto.studentId));
      if (!student || student.status === 'inactive') throw studentNotFound(dto.studentId);
    }
    if (ptm.status !== 'open') throw statusConflict(ptmId, ptm.status, 'booked');
    if (ptm.date < today) throw new ConflictException({ code: 'PTM_PAST', message: 'This meeting day has passed', meta: { ptmId } });
    const slot = await this.loadSlot(client, schoolId, ptmId, slotId, context);
    if (slot.bookedStudentId) throw new ConflictException({ code: 'PTM_SLOT_TAKEN', message: 'This slot is already booked', meta: { slotId } });
    if (caller.kind === 'family' && (await this.ownTeachersOn(context))
      && !(slot.teacherStaffId && (await this.childTeachers(client, [dto.studentId], schoolId, context, today)).has(slot.teacherStaffId))) {
      throw new ForbiddenException({ code: 'PTM_NOT_CHILDS_TEACHER', message: 'Families book with a teacher of the child\'s current classrooms', meta: { slotId } });
    }

    const now = new Date().toISOString();
    const table = this.dynamoDb.getTableName();
    try {
      await this.audit.commit(client, context, [
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: slot.entityKey },
            UpdateExpression: 'SET bookedStudentId = :s, bookedBy = :by, bookedAt = :now, updatedAt = :now, updatedBy = :by, #version = #version + :one',
            ConditionExpression: 'attribute_exists(entityKey) AND attribute_not_exists(bookedStudentId)',
            ExpressionAttributeNames: { '#version': 'version' },
            ExpressionAttributeValues: { ':s': dto.studentId, ':by': context.userId, ':now': now, ':one': 1 },
          },
        },
        {
          Put: {
            TableName: table,
            Item: {
              tenantId: context.tenantId,
              entityKey: EntityKeyBuilder.ptmBooking(schoolId, ptmId, slot.teacherUserId, dto.studentId),
              entityType: 'PTM_BOOKING',
              ptmId, schoolId, teacherUserId: slot.teacherUserId, studentId: dto.studentId, startTime: slot.startTime,
              createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1,
            },
            ConditionExpression: 'attribute_not_exists(entityKey)',
          },
        },
      ], [{ schoolId, action: 'PTM_SLOT_BOOKED', target: { type: 'ptm', id: ptmId }, after: { teacherUserId: slot.teacherUserId, startTime: slot.startTime, studentId: dto.studentId } }]);
    } catch (error) {
      const reasons = (error as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons;
      if (reasons?.[1]?.Code === 'ConditionalCheckFailed') {
        throw new ConflictException({ code: 'PTM_ALREADY_BOOKED', message: 'This student already has a slot with this teacher on this day', meta: { ptmId } });
      }
      throw changed(error, 'PTM_SLOT_TAKEN', { slotId }, 'This slot was just booked');
    }
    return slotDto({ ...slot, bookedStudentId: dto.studentId, bookedBy: context.userId, bookedAt: now, updatedAt: now, updatedBy: context.userId, version: slot.version + 1 }, caller, context);
  }

  /** Frees a booked slot: the booking child's guardian (before the day), the slot's teacher, or a manager. */
  async cancel(schoolId: string, ptmId: string, slotId: string, context: RequestContext): Promise<PtmSlotResponseDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const ptm = await this.load(client, schoolId, ptmId, context);
    const slot = await this.loadSlot(client, schoolId, ptmId, slotId, context);
    const studentId = slot.bookedStudentId;
    if (caller.kind === 'family') {
      // A guardian of another child learns nothing about this slot.
      if (!caller.guardian || !studentId || !caller.studentIds.includes(studentId)) throw slotNotFound(slotId);
      if (ptm.date < (await this.today(context))) throw new ConflictException({ code: 'PTM_PAST', message: 'This meeting day has passed', meta: { ptmId } });
    } else if (caller.kind !== 'manager' && slot.teacherUserId !== context.userId) {
      throw new ForbiddenException({ code: 'PTM_CANCEL_NOT_ALLOWED', message: 'Only the family, the teacher or the school office can cancel this booking' });
    }
    if (!studentId) throw new ConflictException({ code: 'PTM_SLOT_NOT_BOOKED', message: 'This slot is not booked', meta: { slotId } });

    const now = new Date().toISOString();
    const table = this.dynamoDb.getTableName();
    try {
      await this.audit.commit(client, context, [
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: slot.entityKey },
            UpdateExpression: 'REMOVE bookedStudentId, bookedBy, bookedAt, outcome, minutes, minutesBy SET updatedAt = :now, updatedBy = :by, #version = #version + :one',
            ConditionExpression: 'bookedStudentId = :s',
            ExpressionAttributeNames: { '#version': 'version' },
            ExpressionAttributeValues: { ':s': studentId, ':by': context.userId, ':now': now, ':one': 1 },
          },
        },
        { Delete: { TableName: table, Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.ptmBooking(schoolId, ptmId, slot.teacherUserId, studentId) } } },
      ], [{ schoolId, action: 'PTM_BOOKING_CANCELLED', target: { type: 'ptm', id: ptmId }, before: { teacherUserId: slot.teacherUserId, startTime: slot.startTime, studentId } }]);
    } catch (error) {
      throw changed(error, 'PTM_SLOT_CHANGED', { slotId });
    }
    const free: PtmSlotEntity = { ...slot, updatedAt: now, updatedBy: context.userId, version: slot.version + 1 };
    for (const key of ['bookedStudentId', 'bookedBy', 'bookedAt', 'outcome', 'minutes', 'minutesBy'] as const) delete free[key];
    return slotDto(free, caller, context);
  }

  /** The slot's teacher or a manager records the outcome and minutes, or moves the slot's room. */
  async updateSlot(schoolId: string, ptmId: string, slotId: string, dto: UpdatePtmSlotDto, context: RequestContext): Promise<PtmSlotResponseDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    await this.load(client, schoolId, ptmId, context);
    const slot = await this.loadSlot(client, schoolId, ptmId, slotId, context);
    if (caller.kind === 'family') throw slotNotFound(slotId);
    if (caller.kind !== 'manager' && slot.teacherUserId !== context.userId) {
      throw new ForbiddenException({ code: 'PTM_SLOT_NOT_YOURS', message: 'Only the slot\'s teacher or the school office can change it' });
    }
    if ((dto.outcome || dto.minutes) && !slot.bookedStudentId) {
      throw new ConflictException({ code: 'PTM_SLOT_NOT_BOOKED', message: 'Record an outcome or minutes on a booked slot', meta: { slotId } });
    }
    const now = new Date().toISOString();
    const next: PtmSlotEntity = { ...slot, updatedAt: now, updatedBy: context.userId, version: slot.version + 1 };
    if (dto.outcome !== undefined) setOrDrop(next, 'outcome', dto.outcome);
    if (dto.location !== undefined) setOrDrop(next, 'location', dto.location);
    if (dto.minutes !== undefined) {
      setOrDrop(next, 'minutes', dto.minutes);
      next.minutesBy = context.userId;
    }
    try {
      await this.audit.commit(client, context, [{
        Put: {
          TableName: this.dynamoDb.getTableName(),
          Item: next,
          ConditionExpression: 'attribute_exists(entityKey) AND #version = :v',
          ExpressionAttributeNames: { '#version': 'version' },
          ExpressionAttributeValues: { ':v': dto.version },
        },
      }], [{
        schoolId, action: 'PTM_SLOT_UPDATED', target: { type: 'ptm', id: ptmId },
        // Minutes are notes about a child and stay out of the audit trail; the audit says they changed.
        after: { teacherUserId: slot.teacherUserId, startTime: slot.startTime, ...(next.outcome && { outcome: next.outcome }), minutesChanged: dto.minutes !== undefined },
      }]);
    } catch (error) {
      throw changed(error, 'PTM_SLOT_CHANGED', { slotId });
    }
    return slotDto(next, caller, context);
  }

  private async assertOn(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadPtm', context.tenantId))) {
      throw new NotFoundException({ code: 'PTM_DISABLED', message: 'Parent-teacher meetings are not turned on for this school' });
    }
  }

  private async callerFor(schoolId: string, context: RequestContext): Promise<Caller> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    const role = scope.role ?? context.role;
    if (scope.type === 'student' || role === 'Parent' || role === 'Student') {
      return { kind: 'family', scope, guardian: role === 'Parent', studentIds: scope.studentIds ?? [] };
    }
    if (role && MANAGER_ROLES.has(role)) return { kind: 'manager', scope };
    if (role === 'Teacher') return { kind: 'teacher', scope };
    return { kind: 'staff', scope };
  }

  private async requireManager(schoolId: string, context: RequestContext): Promise<void> {
    if ((await this.callerFor(schoolId, context)).kind !== 'manager') {
      throw new ForbiddenException({ code: 'PTM_MANAGERS_ONLY', message: 'Only school leaders and office staff set up meeting days' });
    }
  }

  private async load(client: DynamoDBDocumentClient, schoolId: string, ptmId: string, context: RequestContext): Promise<PtmEntity> {
    const ptm = await this.dynamoDb.getItem<PtmEntity>(client, context.tenantId, EntityKeyBuilder.ptm(schoolId, ptmId), true);
    if (!ptm || ptm.isActive === false || ptm.entityType !== 'PTM') {
      throw new NotFoundException({ code: 'PTM_NOT_FOUND', message: 'No such meeting day at this school', meta: { ptmId } });
    }
    return ptm;
  }

  /** The slot named on the wire as `{teacherUserId}~{HHMM}`; a malformed id or a slot not in this meeting is 404. */
  private async loadSlot(client: DynamoDBDocumentClient, schoolId: string, ptmId: string, slotId: string, context: RequestContext): Promise<PtmSlotEntity> {
    const m = SLOT_ID.exec(slotId);
    if (!m) throw slotNotFound(slotId);
    const slot = await this.dynamoDb.getItem<PtmSlotEntity>(client, context.tenantId, EntityKeyBuilder.ptmSlot(schoolId, ptmId, m[1], `${m[2]}:${m[3]}`), true);
    if (!slot || slot.entityType !== 'PTM_SLOT' || slot.ptmId !== ptmId) throw slotNotFound(slotId);
    return slot;
  }

  /** Families see an open or closed meeting meant for one of their children; anyone else, any meeting except a manager's draft. */
  private async assertVisible(client: DynamoDBDocumentClient, caller: Caller, ptm: PtmEntity, context: RequestContext): Promise<void> {
    if (caller.kind === 'manager') return;
    const hidden = () => new NotFoundException({ code: 'PTM_NOT_FOUND', message: 'No such meeting day at this school', meta: { ptmId: ptm.ptmId } });
    if (ptm.status === 'draft') throw hidden();
    if (caller.kind !== 'family') return;
    const reach = ptm.gradeLevels || ptm.sectionIds ? await this.familyReach(client, caller.studentIds, ptm.schoolId, context, await this.today(context)) : undefined;
    if (familyStudentsFor(ptm, caller.studentIds, reach).length === 0) throw hidden();
  }

  /** Each family student's grade and current classrooms at this school. */
  private async familyReach(client: DynamoDBDocumentClient, studentIds: string[], schoolId: string, context: RequestContext, today: string): Promise<Map<string, { grade?: string; sections: Set<string> }>> {
    const reach = new Map<string, { grade?: string; sections: Set<string> }>();
    for (const studentId of studentIds) {
      const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
      const sections = new Set<string>();
      // GSI2's key is the bare student id, shared across tenants, so the tenant is filtered too.
      const rows = await queryEveryPage<SectionEnrollment>(async (startKey, pageSize) => {
        const r = await this.dynamoDb.queryGSI<SectionEnrollment>(
          client, 'GSI2', studentId, 'SEC_ENROLL#', 'begins_with',
          'isActive = :live AND tenantId = :tenantId', { ':live': true, ':tenantId': context.tenantId },
          undefined, pageSize, true, startKey,
        );
        return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
      }, 100);
      for (const e of rows) {
        const began = (e.beginDate ?? e.enrolledAt)?.slice(0, 10);
        if (e.schoolId === schoolId && (!began || began <= today)) sections.add(e.sectionId);
      }
      reach.set(studentId, { grade: student && student.status !== 'inactive' ? student.currentGradeLevel : undefined, sections });
    }
    return reach;
  }

  /**
   * The staff record a slot belongs to: the teacher's own login link, or else
   * one a manager names, checked to be staff at this school. With
   * `acadPtmOwnTeachers` on a slot needs one, since families book only linked slots.
   */
  private async slotStaffLink(schoolId: string, teacherUserId: string, named: string | undefined, caller: Caller, context: RequestContext): Promise<string | undefined> {
    const { staffId: linked, failed } = await this.identityClient.getOwnStaffId(teacherUserId, context);
    if (failed && teacherUserId === context.userId) {
      throw new ServiceUnavailableException({ code: 'PTM_STAFF_LINK_UNAVAILABLE', message: 'Could not read your staff record; try again' });
    }
    if (linked) {
      if (named && named !== linked) throw new BadRequestException({ code: 'PTM_TEACHER_STAFF_MISMATCH', message: 'That staff record is not this teacher\'s' });
      return linked;
    }
    if (named) {
      if (caller.kind !== 'manager') throw new ForbiddenException({ code: 'PTM_SLOTS_NOT_ALLOWED', message: 'Only school leaders and office staff name a teacher\'s staff record' });
      const staff = await this.identityClient.getStaffIfExists(named, context);
      const atSchool = !!staff && (staff.primarySchoolId === schoolId || (staff.schoolAssignments ?? []).some((a) => a.schoolId === schoolId));
      if (!atSchool) throw new BadRequestException({ code: 'PTM_TEACHER_STAFF_INVALID', message: 'No such staff member at this school' });
      return named;
    }
    if (await this.ownTeachersOn(context)) {
      throw new BadRequestException({ code: 'PTM_TEACHER_STAFF_REQUIRED', message: 'Name the teacher\'s staff record so families can book these slots' });
    }
    return undefined;
  }

  private async ownTeachersOn(context: RequestContext): Promise<boolean> {
    return academicFlagOn('acadPtmOwnTeachers', context.tenantId);
  }

  /** Staff on any of these students' current classrooms at this school today. */
  private async childTeachers(client: DynamoDBDocumentClient, studentIds: string[], schoolId: string, context: RequestContext, today: string): Promise<Set<string>> {
    const reach = await this.familyReach(client, studentIds, schoolId, context, today);
    const sectionIds = new Set([...reach.values()].flatMap((r) => [...r.sections]));
    const teachers = new Set<string>();
    for (const sectionId of sectionIds) {
      const section = await this.dynamoDb.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(schoolId, sectionId));
      if (!section || section.isActive === false) continue;
      for (const s of staffOnDate(section, today)) teachers.add(s.staffId);
    }
    return teachers;
  }

  private async today(context: RequestContext): Promise<string> {
    return localIsoDate(await this.identityClient.getTenantTimezone(context));
  }
}

/** The family's students this meeting is for. */
function familyStudentsFor(p: PtmEntity, studentIds: string[], reach: Map<string, { grade?: string; sections: Set<string> }> | undefined): string[] {
  if (!p.gradeLevels && !p.sectionIds) return studentIds;
  if (!reach) return [];
  return studentIds.filter((id) => {
    const r = reach.get(id);
    return !!r && ((!!r.grade && (p.gradeLevels ?? []).includes(r.grade)) || (p.sectionIds ?? []).some((s) => r.sections.has(s)));
  });
}

function slotDto(s: PtmSlotEntity, caller: Caller, context: RequestContext): PtmSlotResponseDto {
  const school = caller.kind === 'manager' || s.teacherUserId === context.userId;
  const ownFamily = caller.kind === 'family' && !!s.bookedStudentId && caller.studentIds.includes(s.bookedStudentId);
  const staff = caller.kind !== 'family';
  return {
    slotId: `${s.teacherUserId}~${s.startTime.replace(':', '')}`,
    ptmId: s.ptmId,
    teacherUserId: s.teacherUserId,
    startTime: s.startTime,
    endTime: s.endTime,
    ...(s.location && { location: s.location }),
    booked: !!s.bookedStudentId,
    ...((staff || ownFamily) && s.bookedStudentId && { bookedStudentId: s.bookedStudentId }),
    ...((staff || ownFamily) && s.bookedAt && { bookedAt: s.bookedAt }),
    ...(school && s.outcome && { outcome: s.outcome }),
    ...(school && s.minutes && { minutes: s.minutes }),
    version: s.version,
  };
}

function toDto(p: PtmEntity): PtmResponseDto {
  return {
    ptmId: p.ptmId,
    schoolId: p.schoolId,
    title: p.title,
    date: p.date,
    ...(p.notes && { notes: p.notes }),
    ...(p.gradeLevels && { gradeLevels: p.gradeLevels }),
    ...(p.sectionIds && { sectionIds: p.sectionIds }),
    status: p.status,
    createdBy: p.createdBy,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    version: p.version,
  };
}

function setOrDrop<T extends object, K extends keyof T>(row: T, key: K, value: T[K] | null): void {
  if (value === null) delete row[key];
  else row[key] = value;
}

function changed(error: unknown, code: string, meta: Record<string, string>, message = 'This changed meanwhile; read it again and retry'): Error {
  const name = (error as { name?: string }).name;
  if (name === 'TransactionCanceledException' || name === 'ConditionalCheckFailedException') return new ConflictException({ code, message, meta });
  return error as Error;
}

function statusConflict(ptmId: string, status: PtmStatus, to: string): ConflictException {
  return new ConflictException({ code: 'PTM_STATUS_CONFLICT', message: `A ${status} meeting day cannot be ${to}`, meta: { ptmId, status } });
}

function studentNotFound(studentId: string): NotFoundException {
  return new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'No such student at this school', meta: { studentId } });
}

function slotNotFound(slotId: string): NotFoundException {
  return new NotFoundException({ code: 'PTM_SLOT_NOT_FOUND', message: 'No such slot in this meeting', meta: { slotId } });
}

function toMinutes(t: string): number {
  return Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
}

function toTime(m: number): string {
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
