import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { academicFlagOn, decodeKey, forEachQueryPage, localIsoDate, queryEveryPage } from '@app/common-utils';
import {
  STUDENT_LEAVE_MAX_DAYS,
  type CreateStudentLeaveDto,
  type StudentLeaveCategory,
  type StudentLeaveListDto,
  type StudentLeaveQueueQueryDto,
  type StudentLeaveResponseDto,
  type StudentLeaveStatus,
  type UpdateStudentLeaveDto,
} from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { DataScopeService, type DataScope } from '../common/services/data-scope.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { EntityKeyBuilder, GSIKeyBuilder, type BaseEntity, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import type { CourseSection } from '../common/entities/course.entity';
import { isRestrictedGuardian } from '../messaging/family-recipients';
import { staffOnDate, teachingRoleOnDate } from '../sections/section-staff';
import { studentSectionLetters } from '../sections/student-section-letters';
import { ChildTeachersService } from '../messaging/conversations/child-teachers.service';
import { readingGuardians } from '../common/record-access';

export interface StudentLeaveEntity extends BaseEntity {
  entityType: 'STUDENT_LEAVE';
  gsi1pk: string;
  gsi1sk: string;
  leaveId: string;
  schoolId: string;
  studentId: string;
  fromDate: string;
  toDate: string;
  category: StudentLeaveCategory;
  reason: string;
  status: StudentLeaveStatus;
  requestedVia: 'guardian' | 'school';
  requestedBy: string;
  decidedBy?: string;
  decidedAt?: string;
  decisionNote?: string;
  cancelledBy?: string;
  cancelledAt?: string;
  isActive: boolean;
}

/** School roles that may approve, reject and record leave for any student; a Teacher only as the teacher of record of the child's classroom. */
const LEADER_ROLES = new Set(['TenantAdmin', 'Principal', 'VicePrincipal']);
/** Guardians may ask for leave this many days back (a sick note after the fact) and this far ahead. */
const PAST_DAYS = 30;
const FUTURE_DAYS = 180;
const QUEUE_MAX_DAYS = 366;
const QUEUE_MAX_PAGES = 20;

type Caller = { scope: DataScope; kind: 'guardian' | 'student' | 'decider' | 'reader' };

/**
 * #1778 — leave a guardian asks for their own child; school leaders, or the
 * child's teacher, approve or reject it. Approval writes no attendance: the
 * register reads approved leave for the day and the teacher marks it excused.
 * A student who is not the caller's to see is 404, so ids cannot be probed.
 * Off (404) until `acadStudentLeave` is on.
 */
@Injectable()
export class StudentLeaveService {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly dataScope: DataScopeService,
    private readonly identityClient: IdentityClientService,
    private readonly audit: AcademicAuditService,
    private readonly childTeachers: ChildTeachersService,
  ) {}

  private readonly logger = new Logger(StudentLeaveService.name);

  async create(schoolId: string, studentId: string, dto: CreateStudentLeaveDto, context: RequestContext): Promise<StudentLeaveResponseDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, studentId, context);
    if (caller.kind !== 'guardian' && caller.kind !== 'decider') {
      throw new ForbiddenException({ code: 'LEAVE_REQUEST_NOT_ALLOWED', message: 'Only a guardian or the school can ask for leave for a student' });
    }
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    if (!student || student.status === 'inactive') throw notFound(studentId);
    if (caller.kind === 'guardian' && isRestrictedGuardian(student, context.userId)) {
      throw new ForbiddenException({ code: 'LEAVE_REQUEST_NOT_ALLOWED', message: 'Only a guardian or the school can ask for leave for a student' });
    }

    const days = dayCount(dto.fromDate, dto.toDate);
    if (days > STUDENT_LEAVE_MAX_DAYS) {
      throw new BadRequestException({ code: 'LEAVE_TOO_LONG', message: `A leave request covers at most ${STUDENT_LEAVE_MAX_DAYS} days`, meta: { days } });
    }
    if (caller.kind === 'guardian') {
      const today = await this.today(context);
      if (dto.fromDate < addDays(today, -PAST_DAYS) || dto.toDate > addDays(today, FUTURE_DAYS)) {
        throw new BadRequestException({ code: 'LEAVE_DATES_OUT_OF_RANGE', message: `Leave can start up to ${PAST_DAYS} days back and end up to ${FUTURE_DAYS} days ahead`, meta: { today } });
      }
    }
    const clash = (await this.forStudent(client, schoolId, studentId, context.tenantId))
      .find((l) => (l.status === 'pending' || l.status === 'approved') && l.fromDate <= dto.toDate && l.toDate >= dto.fromDate);
    if (clash) {
      throw new ConflictException({ code: 'LEAVE_OVERLAPS', message: 'This student already has leave asked or approved on some of these days', meta: { leaveId: clash.leaveId } });
    }

    const now = new Date().toISOString();
    const leaveId = randomUUID();
    const row: StudentLeaveEntity = {
      tenantId: context.tenantId,
      entityKey: EntityKeyBuilder.studentLeave(schoolId, studentId, leaveId),
      entityType: 'STUDENT_LEAVE',
      gsi1pk: GSIKeyBuilder.schoolScope(context.tenantId, schoolId),
      gsi1sk: GSIKeyBuilder.entitySort('STUDENT_LEAVE', `${dto.fromDate}#${leaveId}`),
      leaveId,
      schoolId,
      studentId,
      fromDate: dto.fromDate,
      toDate: dto.toDate,
      category: dto.category,
      reason: dto.reason,
      status: 'pending',
      requestedVia: caller.kind === 'guardian' ? 'guardian' : 'school',
      requestedBy: context.userId,
      isActive: true,
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    };
    const table = this.dynamoDb.getTableName();
    // One claim row per day, written with the request: two requests racing for the same day cannot both land.
    const claims = daysOf(dto.fromDate, dto.toDate).map((date) => ({
      Put: {
        TableName: table,
        Item: {
          tenantId: context.tenantId,
          entityKey: EntityKeyBuilder.studentLeaveDay(schoolId, studentId, date),
          entityType: 'STUDENT_LEAVE_DAY',
          schoolId, studentId, date, leaveId,
          createdAt: now, createdBy: context.userId, updatedAt: now, updatedBy: context.userId, version: 1,
        },
        ConditionExpression: 'attribute_not_exists(entityKey)',
      },
    }));
    try {
      await this.audit.commit(client, context, [{ Put: { TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } }, ...claims], [{
        schoolId, action: 'STUDENT_LEAVE_REQUESTED', target: { type: 'student_leave', id: leaveId },
        after: { studentId, fromDate: dto.fromDate, toDate: dto.toDate, category: dto.category, requestedVia: row.requestedVia },
      }]);
    } catch (error) {
      const reasons = (error as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons ?? [];
      if (reasons.slice(1, 1 + claims.length).some((r) => r?.Code === 'ConditionalCheckFailed')) {
        throw new ConflictException({ code: 'LEAVE_OVERLAPS', message: 'This student already has leave asked or approved on some of these days' });
      }
      throw error;
    }
    return toDto(row, true);
  }

  async listForStudent(schoolId: string, studentId: string, context: RequestContext): Promise<StudentLeaveListDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, studentId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const rows = await this.forStudent(client, schoolId, studentId, context.tenantId);
    const reasons = caller.kind === 'guardian' || caller.kind === 'decider';
    const homeroomTeacherName = caller.kind === 'guardian' ? await this.homeroomTeacherName(client, schoolId, studentId, context) : undefined;
    return {
      items: rows.sort((a, b) => b.fromDate.localeCompare(a.fromDate)).map((l) => toDto(l, reasons)),
      ...(homeroomTeacherName && { homeroomTeacherName }),
    };
  }

  /**
   * The name, and nothing else, of the child's homeroom teacher today, for a
   * guardian of the child who is not marked contact-restricted: the teacher of
   * record of the daily-register classroom, or of every classroom when one
   * person holds them all (the class-teacher rule). Left out when that does not
   * name one person, or when a read fails: the leave list must still load.
   * Behind `acadFamilyHomeroomName`.
   */
  private async homeroomTeacherName(client: DynamoDBDocumentClient, schoolId: string, studentId: string, context: RequestContext): Promise<string | undefined> {
    if (!(await academicFlagOn('acadFamilyHomeroomName', context.tenantId))) return undefined;
    try {
      const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
      const mine = readingGuardians(student).filter((g) => g.userId === context.userId);
      if (mine.length === 0 || mine.some((g) => g.contactRestricted)) return undefined;

      const today = await this.today(context);
      const identity = { userId: context.userId, jwtToken: context.jwtToken, tenantId: context.tenantId };
      const year = (await this.identityClient.getAcademicYears(schoolId, identity)).find((y) => y.status === 'active');
      if (!year) return undefined;
      const rooms = (await this.childTeachers.sectionsOn(studentId, schoolId, today, context))
        .filter((s) => s.academicYearId === year.yearId && s.status !== 'closed');
      const register = rooms.filter((s) => s.keepsDailyRegister === true);
      const teachers = new Set((register.length > 0 ? register : rooms)
        .map((s) => staffOnDate(s, today).find((a) => a.classroomPosition === 'TeacherOfRecord')?.staffId));
      const [staffId] = teachers;
      if (teachers.size !== 1 || !staffId) return undefined;

      const stored = rooms.find((s) => s.primaryTeacherId === staffId && s.primaryTeacherName)?.primaryTeacherName;
      return stored ?? (await this.identityClient.getStaffNames(schoolId, [staffId], context)).get(staffId)?.name;
    } catch (error) {
      this.logger.warn({ action: 'student_leave.homeroom_name_unavailable', error: error instanceof Error ? error.message : 'unknown' });
      return undefined;
    }
  }

  async update(schoolId: string, studentId: string, leaveId: string, dto: UpdateStudentLeaveDto, context: RequestContext): Promise<StudentLeaveResponseDto> {
    await this.assertOn(context);
    const caller = await this.callerFor(schoolId, studentId, context);
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    const leave = await this.dynamoDb.getItem<StudentLeaveEntity>(client, context.tenantId, EntityKeyBuilder.studentLeave(schoolId, studentId, leaveId), true);
    if (!leave || leave.isActive === false) {
      throw new NotFoundException({ code: 'LEAVE_NOT_FOUND', message: 'No such leave request for this student', meta: { leaveId } });
    }

    let from: StudentLeaveStatus[];
    let to: StudentLeaveStatus;
    if (dto.action === 'cancel') {
      if (caller.kind !== 'guardian' && caller.kind !== 'decider') {
        throw new ForbiddenException({ code: 'LEAVE_CANCEL_NOT_ALLOWED', message: 'Only a guardian or the school can cancel leave' });
      }
      if (caller.kind === 'guardian'
        && isRestrictedGuardian(await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId)), context.userId)) {
        throw new ForbiddenException({ code: 'LEAVE_CANCEL_NOT_ALLOWED', message: 'Only a guardian or the school can cancel leave' });
      }
      if (caller.kind === 'guardian' && leave.status === 'approved' && leave.toDate < (await this.today(context))) {
        throw new ConflictException({ code: 'LEAVE_ALREADY_TAKEN', message: 'This leave has already ended; ask the school to change it', meta: { leaveId } });
      }
      from = ['pending', 'approved'];
      to = 'cancelled';
    } else {
      if (caller.kind !== 'decider') {
        throw new ForbiddenException({ code: 'LEAVE_DECISION_NOT_ALLOWED', message: 'Only the principal, the vice principal or the child\'s class teacher can approve or reject leave' });
      }
      from = ['pending'];
      to = dto.action === 'approve' ? 'approved' : 'rejected';
    }
    if (!from.includes(leave.status)) {
      throw new ConflictException({ code: 'LEAVE_STATUS_CONFLICT', message: `A ${leave.status} request cannot be ${to}`, meta: { leaveId, status: leave.status } });
    }

    const now = new Date().toISOString();
    const names: Record<string, string> = { '#status': 'status', '#version': 'version' };
    const values: Record<string, unknown> = { ':to': to, ':now': now, ':by': context.userId, ':v': dto.version, ':one': 1 };
    from.forEach((s, i) => { values[`:from${i}`] = s; });
    const sets = ['#status = :to', 'updatedAt = :now', 'updatedBy = :by', '#version = #version + :one'];
    if (to === 'cancelled') {
      sets.push('cancelledBy = :by', 'cancelledAt = :now');
    } else {
      sets.push('decidedBy = :by', 'decidedAt = :now');
    }
    if (dto.note !== undefined) {
      sets.push('decisionNote = :note');
      values[':note'] = dto.note;
    }
    const condition = `#version = :v AND #status IN (${from.map((_, i) => `:from${i}`).join(', ')})`;
    const table = this.dynamoDb.getTableName();
    // A cancelled or rejected request frees its days for a new one.
    const releases = to === 'approved' ? [] : daysOf(leave.fromDate, leave.toDate).map((date) => ({
      Delete: {
        TableName: table,
        Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.studentLeaveDay(schoolId, studentId, date) },
        ConditionExpression: 'attribute_not_exists(entityKey) OR leaveId = :leaveId',
        ExpressionAttributeValues: { ':leaveId': leaveId },
      },
    }));
    try {
      await this.audit.commit(client, context, [{
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: leave.entityKey },
          UpdateExpression: `SET ${sets.join(', ')}`,
          ConditionExpression: condition,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        },
      }, ...releases], [{
        schoolId, action: `STUDENT_LEAVE_${to.toUpperCase()}`, target: { type: 'student_leave', id: leaveId },
        before: { studentId, status: leave.status }, after: { studentId, status: to },
      }]);
    } catch (error) {
      if ((error as { name?: string }).name === 'TransactionCanceledException' || (error as { name?: string }).name === 'ConditionalCheckFailedException') {
        throw new ConflictException({ code: 'LEAVE_CHANGED', message: 'The request changed meanwhile; read it again and retry', meta: { leaveId } });
      }
      throw error;
    }
    return toDto({
      ...leave,
      status: to,
      updatedAt: now,
      updatedBy: context.userId,
      version: leave.version + 1,
      ...(to === 'cancelled' ? { cancelledBy: context.userId, cancelledAt: now } : { decidedBy: context.userId, decidedAt: now }),
      ...(dto.note !== undefined && { decisionNote: dto.note }),
    }, caller.kind === 'guardian' || caller.kind === 'decider');
  }

  /**
   * The school's queue: requests with a day between `from` and `to` (default
   * the last 31 days to 180 ahead). A Teacher sees only their own students;
   * guardians and students use the per-student list.
   */
  async queue(query: StudentLeaveQueueQueryDto, context: RequestContext): Promise<StudentLeaveListDto> {
    await this.assertOn(context);
    const scope = await this.dataScope.resolveScope(context.userId, query.schoolId, context);
    const role = scope.role ?? context.role;
    if (scope.type === 'student' || !role || role === 'Parent' || role === 'Student') {
      throw new ForbiddenException({ code: 'LEAVE_QUEUE_STAFF_ONLY', message: 'The leave queue is for school staff' });
    }
    const today = await this.today(context);
    const from = query.from ?? addDays(today, -STUDENT_LEAVE_MAX_DAYS);
    const to = query.to ?? addDays(today, FUTURE_DAYS);
    if (dayCount(from, to) > QUEUE_MAX_DAYS) {
      throw new BadRequestException({ code: 'LEAVE_QUEUE_RANGE_TOO_LONG', message: `Ask for at most ${QUEUE_MAX_DAYS} days at a time` });
    }
    const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
    // A request is keyed by its first day and lasts at most 31 days, so one
    // that began before `from` can still cover it.
    const lo = GSIKeyBuilder.entitySort('STUDENT_LEAVE', addDays(from, -(STUDENT_LEAVE_MAX_DAYS - 1)));
    const hi = GSIKeyBuilder.entitySort('STUDENT_LEAVE', `${to}~`);
    let pages = 0;
    let partial = false as boolean;
    const rows: StudentLeaveEntity[] = [];
    await forEachQueryPage<StudentLeaveEntity>(async (startKey, pageSize) => {
      const r = await client.send(new QueryCommand({
        TableName: this.dynamoDb.getTableName(),
        IndexName: 'GSI1',
        KeyConditionExpression: 'gsi1pk = :pk AND gsi1sk BETWEEN :lo AND :hi',
        ExpressionAttributeValues: { ':pk': GSIKeyBuilder.schoolScope(context.tenantId, query.schoolId), ':lo': lo, ':hi': hi },
        Limit: pageSize,
        ExclusiveStartKey: startKey,
      }));
      return { items: (r.Items ?? []) as StudentLeaveEntity[], lastEvaluatedKey: r.LastEvaluatedKey };
    }, (page) => {
      rows.push(...page);
      if (++pages < QUEUE_MAX_PAGES) return true;
      partial = true;
      return false;
    });
    const seen = scope.type === 'school' ? undefined : new Set(scope.studentIds ?? []);
    const ownClass = role === 'Teacher' ? await this.classTeacherOf(client, scope, today, context) : undefined;
    const reasonsFor = (l: StudentLeaveEntity) => LEADER_ROLES.has(role) || !!ownClass?.has(l.studentId);
    const items = rows
      .filter((l) => l.entityType === 'STUDENT_LEAVE' && l.isActive !== false && l.schoolId === query.schoolId)
      .filter((l) => l.fromDate <= to && l.toDate >= from)
      .filter((l) => !query.status || l.status === query.status)
      .filter((l) => !seen || seen.has(l.studentId))
      .sort((a, b) => a.fromDate.localeCompare(b.fromDate) || a.leaveId.localeCompare(b.leaveId))
      .map((l) => toDto(l, reasonsFor(l)));
    if (await academicFlagOn('acadLeaveSheetReads', context.tenantId)) await this.nameStudents(client, query.schoolId, items, context);
    return { items, ...(partial && { partial: true }) };
  }

  /** #2696 — the name and class of students already in the caller's queue. A failed read leaves them off. */
  private async nameStudents(client: DynamoDBDocumentClient, schoolId: string, items: StudentLeaveResponseDto[], context: RequestContext): Promise<void> {
    const ids = [...new Set(items.map((i) => i.studentId))];
    if (ids.length === 0) return;
    try {
      const identity = { userId: context.userId, jwtToken: context.jwtToken, tenantId: context.tenantId };
      const [students, years] = await Promise.all([
        this.dynamoDb.batchGetItems<Student>(client, ids.map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(id) }))),
        this.identityClient.getAcademicYears(schoolId, identity),
      ]);
      const year = years.find((y) => y.status === 'active');
      const letters = year
        ? await studentSectionLetters(this.dynamoDb, client, context.tenantId, schoolId, ids, year.yearId)
        : new Map<string, string>();
      const byId = new Map(students.map((s) => [s.studentId, s]));
      for (const item of items) {
        const s = byId.get(item.studentId);
        if (!s) continue;
        item.studentName = `${s.firstName} ${s.lastName}`;
        if (s.currentGradeLevel) item.gradeLevel = s.currentGradeLevel;
        const letter = letters.get(item.studentId);
        if (letter) item.sectionLetter = letter;
      }
    } catch (error) {
      this.logger.warn({ action: 'student_leave.names_unavailable', error: error instanceof Error ? error.message : 'unknown' });
    }
  }

  private async assertOn(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadStudentLeave', context.tenantId))) {
      throw new NotFoundException({ code: 'STUDENT_LEAVE_DISABLED', message: 'Student leave is not turned on for this school' });
    }
  }

  /** The caller's relation to the student; a student outside their scope is 404. */
  private async callerFor(schoolId: string, studentId: string, context: RequestContext): Promise<Caller> {
    const scope = await this.dataScope.resolveScope(context.userId, schoolId, context);
    if (!(await this.dataScope.checkStudentInScope(scope, studentId, context))) throw notFound(studentId);
    const role = scope.role ?? context.role;
    if (role === 'Parent') return { scope, kind: 'guardian' };
    if (role === 'Student') return { scope, kind: 'student' };
    if (role && LEADER_ROLES.has(role)) return { scope, kind: 'decider' };
    if (role === 'Teacher') {
      const client = await this.dynamoDb.getClient(context.tenantId, context.jwtToken);
      const own = await this.classTeacherOf(client, scope, await this.today(context), context, studentId);
      if (own.has(studentId)) return { scope, kind: 'decider' };
    }
    return { scope, kind: 'reader' };
  }

  /**
   * The students of the classrooms where the teacher is teacher of record
   * today: the child's class teacher. A co-teacher or assistant is not.
   */
  private async classTeacherOf(client: DynamoDBDocumentClient, scope: DataScope, today: string, context: RequestContext, onlyStudentId?: string): Promise<Set<string>> {
    const own = new Set<string>();
    if (!scope.staffId) return own;
    for (const section of scope.sections ?? []) {
      if (onlyStudentId && !section.studentIds.includes(onlyStudentId)) continue;
      const row = await this.dynamoDb.getItem<CourseSection>(client, context.tenantId, EntityKeyBuilder.section(scope.schoolId, section.sectionId));
      if (row && teachingRoleOnDate(row, scope.staffId, today) === 'primary') {
        for (const id of section.studentIds) own.add(id);
      }
    }
    return own;
  }

  private async forStudent(client: DynamoDBDocumentClient, schoolId: string, studentId: string, tenantId: string): Promise<StudentLeaveEntity[]> {
    const rows = await queryEveryPage<StudentLeaveEntity>(async (startKey, pageSize) => {
      const r = await this.dynamoDb.query<StudentLeaveEntity>(client, tenantId, EntityKeyBuilder.studentLeavePrefix(schoolId, studentId), undefined, undefined, undefined, pageSize, startKey);
      return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
    });
    return rows.filter((l) => l.isActive !== false);
  }

  private async today(context: RequestContext): Promise<string> {
    return localIsoDate(await this.identityClient.getTenantTimezone(context));
  }
}

function notFound(studentId: string): NotFoundException {
  return new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: 'No such student at this school', meta: { studentId } });
}

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function dayCount(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

/** The reason and the decision note are for the family and the deciders only. */
function toDto(l: StudentLeaveEntity, reasons: boolean): StudentLeaveResponseDto {
  return {
    leaveId: l.leaveId,
    schoolId: l.schoolId,
    studentId: l.studentId,
    fromDate: l.fromDate,
    toDate: l.toDate,
    days: dayCount(l.fromDate, l.toDate),
    category: l.category,
    ...(reasons && { reason: l.reason }),
    status: l.status,
    requestedVia: l.requestedVia,
    requestedBy: l.requestedBy,
    requestedAt: l.createdAt,
    ...(l.decidedBy && { decidedBy: l.decidedBy }),
    ...(l.decidedAt && { decidedAt: l.decidedAt }),
    ...(reasons && l.decisionNote && { decisionNote: l.decisionNote }),
    ...(l.cancelledBy && { cancelledBy: l.cancelledBy }),
    ...(l.cancelledAt && { cancelledAt: l.cancelledAt }),
    version: l.version,
  };
}

function daysOf(from: string, to: string): string[] {
  const days: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  return days;
}
