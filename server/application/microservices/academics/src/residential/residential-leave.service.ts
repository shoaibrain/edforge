/**
 * #1947 slice 2 — leave of absence from a residence (an out-pass, exeat or
 * home visit: labels only). A leave is requested for a student with a live
 * stay, approved or rejected, then its actual exit and return are recorded.
 * One open leave per student is held by a guard row written with the leave;
 * the stay cannot end while it exists.
 *
 * requested → approved → out → returned
 *     ↘ rejected   ↘ cancelled (from requested or approved)
 */
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type {
  CancelResidentialLeaveDto,
  CreateResidentialLeaveDto,
  DecideResidentialLeaveDto,
  ExtendResidentialLeaveDto,
  ListResidentialLeavesQueryDto,
  ResidentialLeaveExitDto,
  ResidentialLeaveMovementDto,
  ResidentialLeaveResponseDto,
} from '@aibrains/shared-types';
import { academicFlagOn, decodeKey, localIsoDate, queryEveryPage } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { IdentityClientService } from '../common/services/identity-client.service';
import { CollectorKeys, CollectorsService, type CollectorRow, type NeverHandToRow } from '../collectors/collectors.service';
import { checkCollector, type CollectorCheck, type Person } from './leave-collector-rules';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import { AcademicsOutbox } from '../common/services/academics-outbox';
import { backSafeItem, lateBackItems } from './residential-late-back';
import { ResidentialKeys, ResidentialService, failedAt, type Client, type ResidencyRow } from './residential.service';

type LeaveStatus = ResidentialLeaveResponseDto['status'];

export interface ResidentialLeaveRow {
  tenantId: string;
  entityKey: string;
  entityType: 'RESIDENTIAL_LEAVE';
  leaveId: string;
  schoolId: string;
  studentId: string;
  residencyId: string;
  residenceId: string;
  status: LeaveStatus;
  reason: string;
  destination?: string;
  collectedBy?: string;
  collectorId?: string;
  lateNoticeAt?: string;
  familyLateNoticeAt?: string;
  expectedOut: string;
  expectedReturn: string;
  actualOut?: string;
  actualReturn?: string;
  requestedBy: string;
  familyAgreement?: 'waiting' | 'agreed' | 'declined';
  decidedBy?: string;
  decidedAt?: string;
  decisionNote?: string;
  outNote?: string;
  returnNote?: string;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
}

interface OpenLeaveRow { leaveId: string; studentId: string }

/** A recorded exit or return may run this far ahead of the server clock. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

@Injectable()
export class ResidentialLeaveService {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly audit: AcademicAuditService,
    private readonly residential: ResidentialService,
    private readonly identity: IdentityClientService,
    private readonly collectors: CollectorsService,
  ) {}

  /** Open leaves by default (one guard row per student); history and other statuses need a student. */
  async list(schoolId: string, query: ListResidentialLeavesQueryDto, context: RequestContext): Promise<ResidentialLeaveResponseDto[]> {
    const { client, wardenOf } = await this.residential.access(schoolId, context);
    let rows: ResidentialLeaveRow[];
    if (query.status === 'open') {
      const open = await this.all<OpenLeaveRow>(client, ResidentialKeys.openLeavePrefix(schoolId), context);
      const wanted = open.filter((o) => !query.studentId || o.studentId === query.studentId);
      rows = wanted.length
        ? await this.dynamoDb.batchGetItems<ResidentialLeaveRow>(client, wanted.map((o) => ({ tenantId: context.tenantId, entityKey: ResidentialKeys.leave(schoolId, o.leaveId) })))
        : [];
    } else {
      if (!query.studentId) {
        throw new BadRequestException({ code: 'STUDENT_REQUIRED', message: 'Past leaves are listed one student at a time; pass studentId' });
      }
      rows = (await this.all<ResidentialLeaveRow>(client, ResidentialKeys.leavePrefix(schoolId), context))
        .filter((r) => r.studentId === query.studentId && (query.status === 'all' || r.status === query.status));
    }
    const now = Date.now();
    const views = rows
      .filter((r) => !wardenOf || wardenOf.has(r.residenceId))
      .filter((r) => query.overdue === undefined || isOverdue(r, now) === query.overdue)
      .sort((a, b) => b.expectedOut.localeCompare(a.expectedOut) || b.createdAt.localeCompare(a.createdAt));
    const names = await this.studentNames(client, views.map((r) => r.studentId), context);
    const checks = await Promise.all(views.map((r) => (r.status === 'requested' || r.status === 'approved' ? this.collectorCheck(client, r, context) : undefined)));
    return views.map((r, i) => toLeave(r, now, names.get(r.studentId), checks[i]));
  }

  async create(schoolId: string, dto: CreateResidentialLeaveDto, context: RequestContext): Promise<ResidentialLeaveResponseDto> {
    return this.place(await this.residential.gate(schoolId, context), schoolId, dto, context);
  }

  /** Writes a requested pass; the caller has already decided who may ask. */
  async place(
    client: Client, schoolId: string, dto: CreateResidentialLeaveDto, context: RequestContext, familyAgreement?: 'waiting' | 'agreed',
  ): Promise<ResidentialLeaveResponseDto> {
    const stay = await this.dynamoDb.getItem<{ residencyId: string; schoolId: string }>(client, context.tenantId, ResidentialKeys.studentStay(dto.studentId));
    const residency = stay?.schoolId === schoolId
      ? await this.dynamoDb.getItem<ResidencyRow>(client, context.tenantId, ResidentialKeys.residency(schoolId, stay.residencyId))
      : null;
    if (!stay || !residency || residency.status !== 'active') {
      throw new NotFoundException({ code: 'NOT_RESIDENT', message: 'The student has no live stay at this school' });
    }
    const collector = await this.collector(schoolId, dto.studentId, dto.expectedOut, dto, context);
    const now = new Date().toISOString();
    const leaveId = randomUUID();
    const row: ResidentialLeaveRow = {
      tenantId: context.tenantId, entityKey: ResidentialKeys.leave(schoolId, leaveId), entityType: 'RESIDENTIAL_LEAVE',
      leaveId, schoolId, studentId: dto.studentId, residencyId: residency.residencyId, residenceId: residency.residenceId,
      status: 'requested', reason: dto.reason, expectedOut: iso(dto.expectedOut), expectedReturn: iso(dto.expectedReturn),
      requestedBy: context.userId, createdAt: now, updatedAt: now, updatedBy: context.userId,
      ...(dto.destination && { destination: dto.destination }),
      ...(dto.collectedBy && { collectedBy: dto.collectedBy }),
      ...collector,
      ...(familyAgreement && { familyAgreement }),
    };
    const check = await this.allowedToCollect(client, row, context);
    try {
      await this.audit.commit(client, context, [
        { Put: { TableName: this.table, Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        {
          Put: {
            TableName: this.table,
            Item: { tenantId: context.tenantId, entityKey: ResidentialKeys.openLeave(schoolId, dto.studentId), entityType: 'RESIDENTIAL_LEAVE_OPEN', schoolId, studentId: dto.studentId, leaveId },
            ConditionExpression: 'attribute_not_exists(entityKey)',
          },
        },
        { ConditionCheck: { TableName: this.table, Key: { tenantId: context.tenantId, entityKey: ResidentialKeys.studentStay(dto.studentId) }, ConditionExpression: 'residencyId = :id', ExpressionAttributeValues: { ':id': residency.residencyId } } },
      ], [{
        schoolId, action: 'RESIDENTIAL_LEAVE_REQUESTED', target: { type: 'student', id: dto.studentId },
        after: { leaveId, residencyId: residency.residencyId, expectedOut: row.expectedOut, expectedReturn: row.expectedReturn },
        reason: dto.reason,
      }]);
    } catch (e) {
      const at = failedAt(e);
      if (at.includes(1)) throw new ConflictException({ code: 'RESIDENTIAL_LEAVE_OPEN', message: 'The student already has an open leave of absence' });
      if (at.length) throw this.changedMeanwhile();
      throw e;
    }
    return toLeave(row, Date.now(), undefined, check);
  }

  async decide(schoolId: string, leaveId: string, dto: DecideResidentialLeaveDto, context: RequestContext): Promise<ResidentialLeaveResponseDto> {
    const access = await this.residential.headAccess(schoolId, context);
    const leave = await this.leave(access.client, schoolId, leaveId, context);
    const client = this.residential.keeps(access, leave.residenceId);
    if (access.wardenOf) {
      this.residential.refuseOwnChild(await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(leave.studentId)), context);
    }
    this.expect(leave, ['requested']);
    if (dto.decision === 'approve' && leave.familyAgreement === 'waiting') {
      throw new ConflictException({ code: 'RESIDENTIAL_LEAVE_AWAITING_FAMILY', message: 'A guardian has not agreed to this pass yet' });
    }
    const now = new Date().toISOString();
    const status: LeaveStatus = dto.decision === 'approve' ? 'approved' : 'rejected';
    const next: ResidentialLeaveRow = {
      ...leave, status, decidedBy: context.userId, decidedAt: now, updatedAt: now, updatedBy: context.userId,
      ...(dto.note && { decisionNote: dto.note }),
    };
    const check = status === 'approved' ? await this.allowedToCollect(client, leave, context) : undefined;
    await this.transition(client, leave, next, status === 'rejected', context, {
      action: `RESIDENTIAL_LEAVE_${status.toUpperCase()}`, after: { leaveId, status }, ...(dto.note && { reason: dto.note }),
    });
    return toLeave(next, Date.now(), undefined, check);
  }

  async markOut(schoolId: string, leaveId: string, dto: ResidentialLeaveExitDto, context: RequestContext): Promise<ResidentialLeaveResponseDto> {
    const access = await this.residential.access(schoolId, context);
    const leave = await this.leave(access.client, schoolId, leaveId, context);
    const client = this.residential.keeps(access, leave.residenceId);
    this.expect(leave, ['approved']);
    const at = this.when(dto.at);
    const now = new Date().toISOString();
    const base: ResidentialLeaveRow = { ...leave, status: 'out', actualOut: at, updatedAt: now, updatedBy: context.userId, ...(dto.note && { outNote: dto.note }) };
    // A name given at the exit is checked before anything on the pass can replace it.
    if (dto.collectedBy) await this.allowedToCollect(client, { ...base, collectedBy: dto.collectedBy, collectorId: undefined }, context);
    // The collector on the pass is checked again on the day of the exit: the list may have changed since.
    const named = dto.collectorId ?? (dto.collectedBy ? undefined : leave.collectorId);
    const collector = await this.collector(schoolId, leave.studentId, at, { collectorId: named, collectedBy: dto.collectedBy }, context);
    const next: ResidentialLeaveRow = { ...base, ...(dto.collectedBy && { collectedBy: dto.collectedBy }), ...collector };
    // Someone else took the student: the collector on the pass no longer describes the exit.
    if (dto.collectedBy && !collector.collectorId) delete next.collectorId;
    const check = await this.allowedToCollect(client, next, context);
    await this.transition(client, leave, next, false, context, { action: 'RESIDENTIAL_LEAVE_OUT', after: { leaveId, actualOut: at } }, await this.lateWatch(next, context));
    return toLeave(next, Date.now(), undefined, check);
  }

  async markReturned(schoolId: string, leaveId: string, dto: ResidentialLeaveMovementDto, context: RequestContext): Promise<ResidentialLeaveResponseDto> {
    const access = await this.residential.access(schoolId, context);
    const leave = await this.leave(access.client, schoolId, leaveId, context);
    const client = this.residential.keeps(access, leave.residenceId);
    this.expect(leave, ['out']);
    const at = this.when(dto.at);
    if (leave.actualOut && Date.parse(at) < Date.parse(leave.actualOut)) {
      throw new BadRequestException({ code: 'RETURN_BEFORE_EXIT', message: 'The return cannot be before the recorded exit', meta: { actualOut: leave.actualOut } });
    }
    const now = new Date().toISOString();
    const next: ResidentialLeaveRow = { ...leave, status: 'returned', actualReturn: at, updatedAt: now, updatedBy: context.userId, ...(dto.note && { returnNote: dto.note }) };
    await this.transition(client, leave, next, true, context, {
      action: 'RESIDENTIAL_LEAVE_RETURNED', after: { leaveId, actualReturn: at, late: Date.parse(at) > Date.parse(leave.expectedReturn) },
    }, this.backSafe(leave, context));
    return toLeave(next, Date.now());
  }

  async cancel(schoolId: string, leaveId: string, dto: CancelResidentialLeaveDto, context: RequestContext): Promise<ResidentialLeaveResponseDto> {
    const client = await this.residential.gate(schoolId, context);
    const leave = await this.leave(client, schoolId, leaveId, context);
    this.expect(leave, ['requested', 'approved']);
    const now = new Date().toISOString();
    const next: ResidentialLeaveRow = { ...leave, status: 'cancelled', updatedAt: now, updatedBy: context.userId, ...(dto.note && { decisionNote: dto.note }) };
    await this.transition(client, leave, next, true, context, { action: 'RESIDENTIAL_LEAVE_CANCELLED', after: { leaveId }, ...(dto.note && { reason: dto.note }) });
    return toLeave(next, Date.now());
  }

  /** A guardian agrees or declines a pass their child asked for; declining closes it. */
  async answerAsFamily(client: Client, schoolId: string, studentId: string, leaveId: string, decision: 'agree' | 'decline', context: RequestContext): Promise<ResidentialLeaveResponseDto> {
    const leave = await this.own(client, schoolId, studentId, leaveId, context);
    this.expect(leave, ['requested']);
    if (leave.familyAgreement !== 'waiting') {
      throw new ConflictException({ code: 'RESIDENTIAL_LEAVE_NOT_WAITING', message: 'This pass is not waiting for a guardian' });
    }
    const agreed = decision === 'agree';
    if (agreed && Date.parse(leave.expectedOut) <= Date.now()) {
      throw new ConflictException({ code: 'RESIDENTIAL_LEAVE_LAPSED', message: 'The leaving time has passed, so this pass cannot be agreed to. Decline it and ask again.' });
    }
    const next: ResidentialLeaveRow = {
      ...leave, familyAgreement: agreed ? 'agreed' : 'declined', status: agreed ? 'requested' : 'rejected',
      updatedAt: new Date().toISOString(), updatedBy: context.userId,
    };
    await this.transition(client, leave, next, !agreed, context, {
      action: agreed ? 'RESIDENTIAL_LEAVE_FAMILY_AGREED' : 'RESIDENTIAL_LEAVE_FAMILY_DECLINED', after: { leaveId, status: next.status },
    });
    return toLeave(next, Date.now());
  }

  /** The family takes back a request the school has not decided. */
  async withdrawAsFamily(client: Client, schoolId: string, studentId: string, leaveId: string, caller: 'student' | 'guardian', context: RequestContext): Promise<ResidentialLeaveResponseDto> {
    const leave = await this.own(client, schoolId, studentId, leaveId, context);
    this.expect(leave, ['requested']);
    if (!leave.familyAgreement || (caller === 'student' && leave.requestedBy !== context.userId)) {
      throw new ForbiddenException({ code: 'RESIDENTIAL_LEAVE_NOT_YOURS', message: 'Only whoever asked for this pass, or a guardian for a family request, can take it back' });
    }
    const next: ResidentialLeaveRow = { ...leave, status: 'cancelled', updatedAt: new Date().toISOString(), updatedBy: context.userId };
    await this.transition(client, leave, next, true, context, { action: 'RESIDENTIAL_LEAVE_CANCELLED', after: { leaveId } });
    return toLeave(next, Date.now());
  }

  /** A student's passes, newest exit first. */
  async ofStudent(client: Client, schoolId: string, studentId: string, context: RequestContext): Promise<ResidentialLeaveRow[]> {
    return (await this.all<ResidentialLeaveRow>(client, ResidentialKeys.leavePrefix(schoolId), context))
      .filter((r) => r.studentId === studentId)
      .sort((a, b) => b.expectedOut.localeCompare(a.expectedOut));
  }

  private async own(client: Client, schoolId: string, studentId: string, leaveId: string, context: RequestContext): Promise<ResidentialLeaveRow> {
    const leave = await this.leave(client, schoolId, leaveId, context);
    if (leave.studentId !== studentId) throw new NotFoundException({ code: 'RESIDENTIAL_LEAVE_NOT_FOUND', message: `Leave ${leaveId} not found at the school` });
    return leave;
  }

  private lateBackOn(context: RequestContext): Promise<boolean> {
    return academicFlagOn('acadResidentialLateBack', context.tenantId);
  }

  /** The check that runs at the expected return, written with the exit itself. */
  private async lateWatch(leave: ResidentialLeaveRow, context: RequestContext): Promise<Parameters<AcademicAuditService['commit']>[2]> {
    if (!(await this.lateBackOn(context))) return [];
    const outbox = new AcademicsOutbox(this.dynamoDb);
    return lateBackItems(context.tenantId, leave).map((item) => outbox.transactPut(item));
  }

  /** Written with the return, for whoever was told the student was late. */
  private backSafe(leave: ResidentialLeaveRow, context: RequestContext): Parameters<AcademicAuditService['commit']>[2] {
    if (!leave.lateNoticeAt && !leave.familyLateNoticeAt) return [];
    return [new AcademicsOutbox(this.dynamoDb).transactPut(backSafeItem(context.tenantId, { schoolId: leave.schoolId, leaveId: leave.leaveId }))];
  }

  /** A later return for a student already out; the late checks move with it. Before the exit, the pass is the school's decision. */
  async extend(schoolId: string, leaveId: string, dto: ExtendResidentialLeaveDto, context: RequestContext): Promise<ResidentialLeaveResponseDto> {
    const access = await this.residential.access(schoolId, context);
    const leave = await this.leave(access.client, schoolId, leaveId, context);
    const client = this.residential.keeps(access, leave.residenceId);
    if (access.wardenOf) {
      this.residential.refuseOwnChild(await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(leave.studentId)), context);
    }
    if (!(await this.lateBackOn(context))) {
      throw new ConflictException({ code: 'RESIDENTIAL_LATE_BACK_DISABLED', message: 'Late-back checks are not turned on for this tenant', meta: { flag: 'acadResidentialLateBack' } });
    }
    this.expect(leave, ['out']);
    const expectedReturn = iso(dto.expectedReturn);
    if (Date.parse(expectedReturn) <= Math.max(Date.now(), Date.parse(leave.expectedReturn))) {
      throw new BadRequestException({ code: 'RETURN_NOT_LATER', message: 'The new return must be later than the old one and still ahead', meta: { expectedReturn: leave.expectedReturn } });
    }
    const next: ResidentialLeaveRow = { ...leave, expectedReturn, updatedAt: new Date().toISOString(), updatedBy: context.userId };
    await this.transition(client, leave, next, false, context, {
      action: 'RESIDENTIAL_LEAVE_EXTENDED', after: { leaveId, expectedReturn }, ...(dto.note && { reason: dto.note }),
    }, await this.lateWatch(next, context));
    return toLeave(next, Date.now());
  }

  /**
   * With the late-back and collectors switches on, whoever takes the student is
   * someone on their list for that day; a typed name is refused.
   */
  private async collector(
    schoolId: string, studentId: string, at: string, dto: { collectorId?: string; collectedBy?: string }, context: RequestContext,
  ): Promise<{ collectorId?: string; collectedBy?: string }> {
    if (!dto.collectorId && !dto.collectedBy) return {};
    if (!(await this.lateBackOn(context)) || !(await academicFlagOn('acadCollectors', context.tenantId))) return {};
    const date = localIsoDate(await this.identity.getTenantTimezone(context).catch(() => null), new Date(at));
    const listed = dto.collectorId
      ? (await this.collectors.listCollectorsForRiders(schoolId, [studentId], date, context))[studentId]?.items.find((i) => i.collectorId === dto.collectorId)
      : undefined;
    if (!listed) {
      throw new UnprocessableEntityException({ code: 'COLLECTOR_NOT_ON_LIST', message: "Only a person on the student's collectors list can collect them", meta: { date } });
    }
    return { collectorId: listed.collectorId, collectedBy: listed.name };
  }

  // ── helpers ─────────────────────────────────────────────────────────

  /** Refuses, and records the attempt, when the person named must not collect this student. */
  private async allowedToCollect(client: Client, leave: ResidentialLeaveRow, context: RequestContext): Promise<CollectorCheck | undefined> {
    const check = await this.collectorCheck(client, leave, context);
    if (check !== 'blocked') return check;
    await this.audit.commit(client, context, [], [{
      schoolId: leave.schoolId, action: 'RESIDENTIAL_LEAVE_COLLECTOR_REFUSED', target: { type: 'student', id: leave.studentId }, after: { leaveId: leave.leaveId },
    }]);
    throw new ConflictException({ code: 'RESIDENTIAL_COLLECTOR_BLOCKED', message: 'This person may not collect this student. Ask the school office.' });
  }

  /** No name on the pass, nothing to check. A guardian marked no-contact and the never-hand-to list both block. */
  private async collectorCheck(client: Client, leave: ResidentialLeaveRow, context: RequestContext): Promise<CollectorCheck | undefined> {
    if (!leave.collectedBy) return undefined;
    const [student, added, never, timezone] = await Promise.all([
      this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(leave.studentId), true),
      this.all<CollectorRow>(client, CollectorKeys.collectorPrefix(leave.schoolId, leave.studentId), context),
      this.all<NeverHandToRow>(client, CollectorKeys.neverHandToPrefix(leave.schoolId, leave.studentId), context),
      this.identity.getTenantTimezone(context).catch(() => null),
    ]);
    const guardians = student?.guardians ?? [];
    const person = (g: (typeof guardians)[number]): Person => ({ first: g.firstName, last: g.lastName, relationship: g.relationship });
    const restricted = new Set(guardians.filter((g) => g.contactRestricted && g.userId).map((g) => g.userId));
    const day = localIsoDate(timezone ?? null, new Date(leave.expectedOut));
    const named = (name: string): Person => {
      const at = name.trim().lastIndexOf(' ');
      return at < 0 ? { first: name, last: '' } : { first: name.slice(0, at), last: name.slice(at + 1) };
    };
    const blocked = [
      ...guardians.filter((g) => g.contactRestricted).map(person),
      ...never.filter((n) => n.isActive !== false).flatMap((n) => [named(n.name), ...guardians.filter((g) => g.guardianId === n.contactId).map(person)]),
    ];
    const allowed = [
      ...guardians.filter((g) => g.canPickup && !g.contactRestricted).map(person),
      ...added.filter((c) => c.isActive !== false && c.status === 'active' && (!c.validOn || c.validOn.includes(day)) && !restricted.has(c.addedBy.userId)).map((c) => named(c.name)),
    ];
    return checkCollector(leave.collectedBy, allowed, blocked);
  }

  private get table(): string {
    return this.dynamoDb.getTableName();
  }

  /** Writes `next` only if the row still has the status read, and frees the student's guard when the leave closes. */
  private async transition(
    client: Client, leave: ResidentialLeaveRow, next: ResidentialLeaveRow, closes: boolean, context: RequestContext,
    event: { action: string; after: Record<string, unknown>; reason?: string },
    also: Parameters<AcademicAuditService['commit']>[2] = [],
  ): Promise<void> {
    try {
      await this.audit.commit(client, context, [
        {
          Put: {
            TableName: this.table, Item: next,
            ConditionExpression: '#s = :was AND updatedAt = :read', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':was': leave.status, ':read': leave.updatedAt },
          },
        },
        ...(closes ? [{
          Delete: {
            TableName: this.table, Key: { tenantId: context.tenantId, entityKey: ResidentialKeys.openLeave(leave.schoolId, leave.studentId) },
            ConditionExpression: 'leaveId = :id', ExpressionAttributeValues: { ':id': leave.leaveId },
          },
        }] : []),
        ...also,
      ], [{
        schoolId: leave.schoolId, action: event.action, target: { type: 'student', id: leave.studentId },
        before: { leaveId: leave.leaveId, status: leave.status }, after: event.after,
        ...(event.reason && { reason: event.reason }),
      }]);
    } catch (e) {
      if (failedAt(e).length) throw this.changedMeanwhile();
      throw e;
    }
  }

  private async leave(client: Client, schoolId: string, leaveId: string, context: RequestContext): Promise<ResidentialLeaveRow> {
    const row = await this.dynamoDb.getItem<ResidentialLeaveRow>(client, context.tenantId, ResidentialKeys.leave(schoolId, leaveId));
    if (!row) throw new NotFoundException({ code: 'RESIDENTIAL_LEAVE_NOT_FOUND', message: `Leave ${leaveId} not found at the school` });
    return row;
  }

  private expect(leave: ResidentialLeaveRow, allowed: LeaveStatus[]): void {
    if (!allowed.includes(leave.status)) {
      throw new ConflictException({ code: 'RESIDENTIAL_LEAVE_STATE', message: `This leave is ${leave.status}`, meta: { status: leave.status, allowed } });
    }
  }

  private when(at: string | undefined): string {
    if (!at) return new Date().toISOString();
    if (Date.parse(at) > Date.now() + CLOCK_SKEW_MS) {
      throw new BadRequestException({ code: 'TIME_IN_FUTURE', message: 'An exit or return cannot be recorded ahead of time' });
    }
    return iso(at);
  }

  private async all<T>(client: Client, prefix: string, context: RequestContext): Promise<T[]> {
    return queryEveryPage<T>(async (startKey, limit) => {
      const page = await this.dynamoDb.query<T>(client, context.tenantId, prefix, undefined, undefined, undefined, limit, startKey);
      return { items: page.items, lastEvaluatedKey: decodeKey(page.lastEvaluatedKey) };
    });
  }

  private async studentNames(client: Client, ids: string[], context: RequestContext): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const students = await this.dynamoDb.batchGetItems<Student>(client, [...new Set(ids)].map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.student(id) })));
    return new Map(students.map((s) => [s.studentId, [s.firstName, s.middleName, s.lastName].map((p) => p?.trim()).filter(Boolean).join(' ')]));
  }

  private changedMeanwhile() {
    return new ConflictException({ code: 'RESIDENTIAL_CHANGED', message: 'Someone changed this at the same time; reload and try again' });
  }
}

const iso = (s: string): string => new Date(s).toISOString();

/** Out and past the expected return. */
function isOverdue(r: ResidentialLeaveRow, now: number): boolean {
  return r.status === 'out' && Date.parse(r.expectedReturn) < now;
}

function toLeave(r: ResidentialLeaveRow, now: number, studentName?: string, collectorCheck?: CollectorCheck): ResidentialLeaveResponseDto {
  return {
    leaveId: r.leaveId, schoolId: r.schoolId, studentId: r.studentId, residencyId: r.residencyId, residenceId: r.residenceId,
    status: r.status, reason: r.reason, expectedOut: r.expectedOut, expectedReturn: r.expectedReturn,
    overdue: isOverdue(r, now), requestedBy: r.requestedBy, createdAt: r.createdAt, updatedAt: r.updatedAt,
    ...(studentName && { studentName }),
    ...(collectorCheck && { collectorCheck }),
    ...(r.destination && { destination: r.destination }),
    ...(r.collectedBy && { collectedBy: r.collectedBy }),
    ...(r.collectorId && { collectorId: r.collectorId }),
    ...(r.lateNoticeAt && { lateNoticeAt: r.lateNoticeAt }),
    ...(r.familyLateNoticeAt && { familyLateNoticeAt: r.familyLateNoticeAt }),
    ...(r.actualOut && { actualOut: r.actualOut }),
    ...(r.actualReturn && { actualReturn: r.actualReturn }),
    ...(r.decidedBy && { decidedBy: r.decidedBy }),
    ...(r.decidedAt && { decidedAt: r.decidedAt }),
    ...(r.familyAgreement && { familyAgreement: r.familyAgreement }),
    ...(r.decisionNote && { decisionNote: r.decisionNote }),
  };
}
