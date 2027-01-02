/**
 * Leave Service - Identity Service
 * 
 * Manages staff leave requests with approval workflow.
 */

import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Optional,
  ConflictException,
} from '@nestjs/common';
import { newOutboxItem } from '@app/common-utils';
import { STAFF_LEAVE_DECIDED, type StaffLeaveDecidedPayload } from './leave-decided';
import { v5 as uuidv5 } from 'uuid';
import { academicFlagOn } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityEventsService } from '../common/services/identity-events.service';
import {
  Leave,
  LeaveType,
  LeaveStatus,
  createLeaveEntity,
  LeaveKeyBuilder,
  calculateLeaveDays,
} from '../common/entities/leave.entity';
import {
  Staff,
  StaffKeyBuilder,
} from '../common/entities/staff.entity';
import {
  RequestContext,
  PaginatedResult,
} from '../common/entities/base.entity';
import { tenantTimeZone } from '../common/services/tenant-time-zone';
import { VisitingStaffLeave } from './visiting-staff-leave';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type {
  CreateLeaveRequestDto,
  LeaveCoverItemDto,
  ReopenLeaveDto,
  SetLeaveClassCoverDto,
  UpdateLeaveRequestDto,
  LeaveRequestResponseDto,
  LeaveFilterDto,
  ApproveLeaveDto,
  RejectLeaveDto,
} from '@aibrains/shared-types';

const SCHOOL_LEAVE_MAX_PAGES = 10;
const LEAVE_WAITING_DAYS = 90;
const LEAVE_ID_NAMESPACE = '8b0f3c52-6a1d-4d0e-9a7b-2f5c1e4d9a10';
/** Most times the same days can be asked again after being turned down or cancelled. */
const SAME_LEAVE_MAX = 25;

/** Works at `schoolId` now: primary school, or an assignment without an end date. */
function worksAt(staff: Pick<Staff, 'primarySchoolId' | 'schoolAssignments'>, schoolId: string): boolean {
  return staff.primarySchoolId === schoolId || (staff.schoolAssignments ?? []).some((a) => a.schoolId === schoolId && !a.endDate);
}

@Injectable()
export class LeaveService {
  private readonly logger = new Logger(LeaveService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: IdentityEventsService,
    @Optional() private readonly visiting?: VisitingStaffLeave,
  ) {}

  // ============================================
  // Create Leave Request
  // ============================================

  async createLeaveRequest(
    staffId: string,
    createDto: CreateLeaveRequestDto,
    context: RequestContext
  ): Promise<LeaveRequestResponseDto> {
    // Validate that end date is on or after start date
    if (new Date(createDto.endDate) < new Date(createDto.startDate)) {
      throw new BadRequestException('End date must be on or after start date');
    }

    const now = new Date().toISOString();

    // Verify staff exists
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const staff = await this.dynamoDBClient.getItem<Staff>(
      client,
      context.tenantId,
      StaffKeyBuilder.staff(staffId)
    );

    if (!staff) {
      throw new NotFoundException('Staff member not found');
    }

    const { leaveId, existing } = await this.sameLeave(client, staffId, createDto, context);
    if (existing) return this.answerRepeat(existing, createDto);

    const substitute = createDto.substituteStaffId
      ? await this.resolveSubstitute(client, createDto.substituteStaffId, staffId, staff.primarySchoolId, context)
      : undefined;

    // Calculate total days
    const totalDays = calculateLeaveDays(
      createDto.startDate,
      createDto.endDate,
      createDto.durationType
    );

    const leave = createLeaveEntity(
      context.tenantId,
      staffId,
      leaveId,
      {
        staffId,
        staffName: `${staff.firstName} ${staff.lastSurname}`,
        schoolId: staff.primarySchoolId,
        leaveType: createDto.leaveType as LeaveType,
        startDate: createDto.startDate,
        endDate: createDto.endDate,
        durationType: createDto.durationType as any,
        hours: createDto.hours,
        totalDays,
        reason: createDto.reason,
        notes: createDto.notes,
        documentUrl: createDto.documentUrl,
        documentFileName: createDto.documentFileName,
        status: 'pending',
        substituteStaffId: substitute?.staffId,
        substituteStaffName: substitute?.name,
        coverageNotes: createDto.coverageNotes,
        emergencyContact: createDto.emergencyContact as any,
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      }
    );

    try {
      await this.dynamoDBClient.putItem(client, leave, 'attribute_not_exists(entityKey)');
    } catch (err) {
      if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
      const first = await this.dynamoDBClient.getItem<Leave>(client, context.tenantId, LeaveKeyBuilder.leave(staffId, leaveId));
      if (!first) throw err;
      return this.answerRepeat(first, createDto);
    }

    this.logger.log(`Leave request created: ${leaveId} for staff ${staffId}`);

    // Publish event
    this.eventsService.publishEvent({
      eventType: 'LeaveRequested',
      timestamp: now,
      tenantId: context.tenantId,
      leaveId,
      staffId,
      leaveType: createDto.leaveType,
      startDate: createDto.startDate,
      endDate: createDto.endDate,
      totalDays,
    }).catch(err => this.logger.error('Failed to publish LeaveRequested event', err));

    return this.toLeaveResponse(leave);
  }

  // ============================================
  // Get Leave Request
  // ============================================

  async getLeaveRequest(
    staffId: string,
    leaveId: string,
    context: RequestContext
  ): Promise<LeaveRequestResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const leave = await this.dynamoDBClient.getItem<Leave>(
      client,
      context.tenantId,
      LeaveKeyBuilder.leave(staffId, leaveId)
    );

    if (!leave) {
      throw new NotFoundException('Leave request not found');
    }

    return this.toLeaveResponse(leave);
  }

  // ============================================
  // List Leave Requests for Staff
  // ============================================

  async listLeaveRequests(
    staffId: string,
    context: RequestContext,
    filter?: LeaveFilterDto
  ): Promise<PaginatedResult<LeaveRequestResponseDto>> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const limit = filter?.limit || 20;

    const result = await this.dynamoDBClient.queryFilled<Leave>(
      client,
      context.tenantId,
      LeaveKeyBuilder.leavesPrefix(staffId),
      {
        filterExpression: 'entityType = :entityType',
        expressionAttributeValues: { ':entityType': 'LEAVE' },
        match: (l) =>
          (!filter?.leaveType || l.leaveType === filter.leaveType) &&
          (!filter?.status || l.status === filter.status),
        limit,
        cursor: filter?.cursor,
      },
    );

    return { ...result, items: result.items.map(l => this.toLeaveResponse(l)) };
  }

  // ============================================
  // List a school's leave overlapping a date range
  // ============================================

  /**
   * Every leave row filed under `schoolId` (the staff member's primary school),
   * plus approved leave of staff who also work there, whose dates overlap `from`..`to`, oldest start first. One GSI1 partition
   * (SCHOOL#id, LEAVE#startDate) holds them, so a month is one or two pages,
   * not a call per person. The partition is read newest start first from
   * `to`, so when the page cap hits (`truncated`) it is the oldest rows that
   * are missing, not the requested range.
   */
  async listSchoolLeave(
    schoolId: string,
    range: { from: string; to: string; status?: LeaveStatus },
    context: RequestContext,
  ): Promise<{ items: LeaveRequestResponseDto[]; truncated: boolean }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const values: Record<string, string> = { ':entityType': 'LEAVE', ':from': range.from, ':to': range.to };
    let filter = 'entityType = :entityType AND startDate <= :to AND endDate >= :from';
    if (range.status) {
      filter += ' AND #status = :status';
      values[':status'] = range.status;
    }
    const items: Leave[] = [];
    let cursor: Record<string, any> | undefined;
    let pages = 0;
    do {
      const page = await this.dynamoDBClient.queryGSI<Leave>(
        client,
        'GSI1',
        LeaveKeyBuilder.schoolLookup(schoolId),
        `${LeaveKeyBuilder.dateSort(range.to)}~`,
        'lte',
        filter,
        values,
        range.status ? { '#status': 'status' } : undefined,
        500,
        cursor,
        { scanIndexForward: false },
      );
      items.push(...page.items.filter((l) => l.tenantId === context.tenantId));
      cursor = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString('utf8')) : undefined;
      pages += 1;
    } while (cursor && pages < SCHOOL_LEAVE_MAX_PAGES);

    const away = !range.status || range.status === 'approved'
      ? await this.visiting?.approvedElsewhere(client, context.tenantId, schoolId, range)
      : undefined;
    const rows = [
      ...items.map((l) => this.toLeaveResponse(l)),
      ...(away ?? []).map((l) => this.toAwayResponse(l)),
    ];

    rows.sort((a, b) => a.startDate.localeCompare(b.startDate) || a.staffName.localeCompare(b.staffName));
    return { items: rows, truncated: !!cursor };
  }

  /**
   * Pending requests from the school's today to 90 days on. Undefined when the
   * read stopped at the page cap, so a part count is never given.
   */
  async schoolLeaveWaiting(schoolId: string, context: RequestContext, now: Date = new Date()): Promise<number | undefined> {
    const timeZone = await tenantTimeZone(this.dynamoDBClient, context);
    const from = new Intl.DateTimeFormat('en-CA', { timeZone }).format(now);
    const to = new Date(Date.parse(from) + LEAVE_WAITING_DAYS * 86_400_000).toISOString().slice(0, 10);
    const { items, truncated } = await this.listSchoolLeave(schoolId, { from, to, status: 'pending' }, context);
    return truncated ? undefined : items.length;
  }

  /**
   * R4B-9 — approved leave in `from`..`to` as one entry per day with anyone
   * away: the number of distinct staff, never who. `truncated` as above.
   */
  async schoolLeaveCounts(
    schoolId: string,
    range: { from: string; to: string },
    context: RequestContext,
  ): Promise<{ items: Array<{ date: string; count: number }>; truncated: boolean }> {
    const { items, truncated } = await this.listSchoolLeave(schoolId, { ...range, status: 'approved' }, context);
    const away = new Map<string, Set<string>>();
    for (const l of items) {
      const first = l.startDate.slice(0, 10) > range.from ? l.startDate.slice(0, 10) : range.from;
      const last = l.endDate.slice(0, 10) < range.to ? l.endDate.slice(0, 10) : range.to;
      for (let d = first; d <= last; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) {
        away.set(d, (away.get(d) ?? new Set<string>()).add(l.staffId));
      }
    }
    return { items: [...away.keys()].sort().map((date) => ({ date, count: away.get(date)!.size })), truncated };
  }

  /**
   * R4B-11 — leave at the school in `from`..`to` that the caller is away on or
   * covers as the substitute, without the HR detail. The caller's staff row
   * is found by their sign-in email; none means no rows.
   */
  async schoolLeaveInvolvingMe(
    schoolId: string,
    range: { from: string; to: string; status?: LeaveStatus },
    context: RequestContext,
  ): Promise<{ items: LeaveCoverItemDto[]; truncated: boolean }> {
    const me = await this.callerStaffId(context);
    if (!me) return { items: [], truncated: false };
    const { items, truncated } = await this.listSchoolLeave(schoolId, range, context);
    return {
      items: items
        .filter((l) => l.staffId === me || l.substituteStaffId === me || l.classCover?.some((c) => c.substituteStaffId === me))
        .map((l) => ({
          leaveId: l.leaveId,
          schoolId: l.schoolId,
          staffId: l.staffId,
          staffName: l.staffName,
          substituteStaffId: l.substituteStaffId ?? null,
          substituteStaffName: l.substituteStaffName ?? null,
          startDate: l.startDate,
          endDate: l.endDate,
          durationType: l.durationType,
          hours: l.hours ?? null,
          status: l.status,
          coverageNotes: l.coverageNotes ?? null,
          ...(l.classCover?.length && {
            classCover: l.staffId === me || l.substituteStaffId === me ? l.classCover : l.classCover.filter((c) => c.substituteStaffId === me),
          }),
        })),
      truncated,
    };
  }

  /** Approved leave that names a substitute, as who covers whom and when. */
  async schoolCover(schoolId: string, range: { from: string; to: string }, context: RequestContext) {
    const { items, truncated } = await this.listSchoolLeave(schoolId, { ...range, status: 'approved' }, context);
    return {
      items: items
        .filter((l) => l.substituteStaffId)
        .map((l) => ({
          staffId: l.staffId,
          staffName: l.staffName,
          substituteStaffId: l.substituteStaffId as string,
          substituteStaffName: l.substituteStaffName ?? null,
          startDate: l.startDate,
          endDate: l.endDate,
        })),
      truncated,
    };
  }

  private async callerStaffId(context: RequestContext): Promise<string | undefined> {
    if (!context.email) return undefined;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    // GSI2 (EMAIL#) is not tenant-scoped: filter by tenant (R2.2).
    const result = await this.dynamoDBClient.queryGSI<Staff>(
      client,
      'GSI2',
      StaffKeyBuilder.emailLookup(context.email),
      'STAFF#',
      'begins_with',
      'entityType = :entityType AND tenantId = :tenantId',
      { ':entityType': 'STAFF', ':tenantId': context.tenantId },
    );
    const staff = result.items.find((s) => !s.userId || s.userId === context.userId);
    return staff?.staffId;
  }

  /** The cover must be another staff member, active and employed (not on leave), who works at the leave's school. */
  private async resolveSubstitute(
    client: DynamoDBDocumentClient,
    substituteStaffId: string,
    staffId: string,
    schoolId: string,
    context: RequestContext,
  ): Promise<{ staffId: string; name: string }> {
    if (substituteStaffId === staffId) {
      throw new BadRequestException({ code: 'LEAVE_SUBSTITUTE_INVALID', message: 'A staff member cannot cover their own leave' });
    }
    const sub = await this.dynamoDBClient.getItem<Staff>(client, context.tenantId, StaffKeyBuilder.staff(substituteStaffId));
    const active = !!sub && (sub.status ?? 'active') === 'active' && (sub.employmentStatus ?? 'active') === 'active' && !sub.archivedAt;
    if (!sub || !active || !worksAt(sub, schoolId)) {
      throw new BadRequestException({
        code: 'LEAVE_SUBSTITUTE_INVALID',
        message: 'The substitute must be an active staff member at this school',
      });
    }
    return { staffId: sub.staffId, name: `${sub.firstName} ${sub.lastSurname}` };
  }

  // ============================================
  // Approve Leave Request
  // ============================================

  async approveLeaveRequest(
    staffId: string,
    leaveId: string,
    approveDto: ApproveLeaveDto,
    context: RequestContext
  ): Promise<LeaveRequestResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const leave = await this.dynamoDBClient.getItem<Leave>(
      client,
      context.tenantId,
      LeaveKeyBuilder.leave(staffId, leaveId)
    );

    if (!leave) {
      throw new NotFoundException('Leave request not found');
    }

    if (leave.status !== 'pending') {
      return this.repeatedApproval(leave, approveDto);
    }

    const substitute = approveDto.substituteStaffId
      ? await this.resolveSubstitute(client, approveDto.substituteStaffId, staffId, leave.schoolId, context)
      : undefined;

    // A TenantAdmin may approve their own leave; the record says nobody else did.
    const own = context.globalRole === 'TenantAdmin'
      && (await this.dynamoDBClient.getItem<Staff>(client, context.tenantId, StaffKeyBuilder.staff(staffId)))?.userId === context.userId;

    const now = new Date().toISOString();

    const answered = await this.answerPending(
      client,
      context,
      LeaveKeyBuilder.leave(staffId, leaveId),
      'SET #status = :status, approvedBy = :approvedBy, approvedAt = :approvedAt, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = #version + :inc' +
        (own ? ', noSecondPerson = :noSecondPerson' : '') +
        (substitute ? ', substituteStaffId = :substituteStaffId, substituteStaffName = :substituteStaffName' : ''),
      {
        ':status': 'approved',
        ':pending': 'pending',
        ':approvedBy': context.userId,
        ':approvedAt': now,
        ':updatedAt': now,
        ':updatedBy': context.userId,
        ':inc': 1,
        ...(own && { ':noSecondPerson': true }),
        ...(substitute && { ':substituteStaffId': substitute.staffId, ':substituteStaffName': substitute.name }),
      },
    );
    if (!answered.written) return this.repeatedApproval(answered.leave, approveDto);
    const updatedLeave = answered.leave;

    this.logger.log(`Leave approved: ${leaveId}`);
    if (!own) await this.queueDecisionNotice(client, context, updatedLeave, 'approved');

    // Publish event
    this.eventsService.publishEvent({
      eventType: 'LeaveApproved',
      timestamp: now,
      tenantId: context.tenantId,
      leaveId,
      staffId,
      approvedBy: context.userId,
    }).catch(err => this.logger.error('Failed to publish LeaveApproved event', err));

    return this.toLeaveResponse(updatedLeave);
  }

  // ============================================
  // Reject Leave Request
  // ============================================

  async rejectLeaveRequest(
    staffId: string,
    leaveId: string,
    rejectDto: RejectLeaveDto,
    context: RequestContext
  ): Promise<LeaveRequestResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const leave = await this.dynamoDBClient.getItem<Leave>(
      client,
      context.tenantId,
      LeaveKeyBuilder.leave(staffId, leaveId)
    );

    if (!leave) {
      throw new NotFoundException('Leave request not found');
    }

    if (leave.status !== 'pending') {
      return this.repeatedRejection(leave, rejectDto);
    }

    const now = new Date().toISOString();

    const answered = await this.answerPending(
      client,
      context,
      LeaveKeyBuilder.leave(staffId, leaveId),
      'SET #status = :status, rejectionReason = :rejectionReason, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = #version + :inc',
      {
        ':status': 'rejected',
        ':pending': 'pending',
        ':rejectionReason': rejectDto.rejectionReason,
        ':updatedAt': now,
        ':updatedBy': context.userId,
        ':inc': 1,
      },
    );
    if (!answered.written) return this.repeatedRejection(answered.leave, rejectDto);
    const updatedLeave = answered.leave;

    this.logger.log(`Leave rejected: ${leaveId}`);
    await this.queueDecisionNotice(client, context, updatedLeave, 'declined');

    return this.toLeaveResponse(updatedLeave);
  }

  // ============================================
  // Cancel Leave Request
  // ============================================

  async cancelLeaveRequest(
    staffId: string,
    leaveId: string,
    reason: string,
    context: RequestContext,
    opts: { onlyPending?: boolean } = {}
  ): Promise<LeaveRequestResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const leave = await this.dynamoDBClient.getItem<Leave>(
      client,
      context.tenantId,
      LeaveKeyBuilder.leave(staffId, leaveId)
    );

    if (!leave) {
      throw new NotFoundException('Leave request not found');
    }

    // #2374 — a staff member withdrawing their own leave may do so only while it
    // is pending, checked again at the write so an approval that lands between
    // the guard's read and this update is not overturned.
    const selfDecided = () => new ForbiddenException({
      code: 'LEAVE_SELF_DECIDED',
      message: 'Leave that has been decided can be cancelled only by the principal',
    });
    if (opts.onlyPending && leave.status !== 'pending') throw selfDecided();

    if (!['pending', 'approved'].includes(leave.status)) {
      throw new BadRequestException('Only pending or approved leave requests can be cancelled');
    }

    const now = new Date().toISOString();

    const values: Record<string, unknown> = {
      ':status': 'cancelled',
      ':cancellationReason': reason,
      ':cancelledAt': now,
      ':updatedAt': now,
      ':updatedBy': context.userId,
      ':inc': 1,
    };
    if (opts.onlyPending) values[':pending'] = 'pending';
    let updatedLeave: Leave;
    try {
      updatedLeave = await this.dynamoDBClient.updateItem<Leave>(
        client,
        context.tenantId,
        LeaveKeyBuilder.leave(staffId, leaveId),
        'SET #status = :status, cancellationReason = :cancellationReason, cancelledAt = :cancelledAt, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = #version + :inc',
        values,
        opts.onlyPending ? '#status = :pending' : undefined,
        { '#status': 'status', '#version': 'version' }
      );
    } catch (err) {
      if (opts.onlyPending && (err as { name?: string }).name === 'ConditionalCheckFailedException') throw selfDecided();
      throw err;
    }

    this.logger.log(`Leave cancelled: ${leaveId}`);

    // Sprint C0.b.1 — emit LeaveCancelled to match Approve/Reject parity.
    // Best-effort: failures don't block the response (consistent with the
    // approve path on line 246).
    this.eventsService.publishEvent({
      eventType: 'LeaveCancelled',
      timestamp: now,
      tenantId: context.tenantId,
      leaveId,
      staffId,
      cancelledBy: context.userId,
      cancellationReason: reason,
    }).catch(err => this.logger.error('Failed to publish LeaveCancelled event', err));

    return this.toLeaveResponse(updatedLeave);
  }

  // ============================================
  // Reopen and cover per period (#2696)
  // ============================================

  /** An approved or rejected request goes back to pending; the undone answer is kept in `history`. */
  async reopenLeaveRequest(
    staffId: string,
    leaveId: string,
    dto: ReopenLeaveDto,
    context: RequestContext,
  ): Promise<LeaveRequestResponseDto> {
    await this.assertLeaveSheetsOn(context);
    const { client, leave } = await this.requireLeave(staffId, leaveId, context);
    if (leave.status !== 'approved' && leave.status !== 'rejected') {
      throw new ConflictException({ code: 'LEAVE_STATUS_CONFLICT', message: `A ${leave.status} request cannot be reopened`, meta: { status: leave.status } });
    }
    const owner = await this.dynamoDBClient.getItem<Staff>(client, context.tenantId, StaffKeyBuilder.staff(staffId));
    if (owner?.userId === context.userId) {
      throw new ForbiddenException({ code: 'LEAVE_SELF_DECISION', message: 'Your own leave is decided by someone else' });
    }
    if (leave.status === 'rejected') await this.assertNotAskedAgain(client, leave, context);
    const now = new Date().toISOString();
    const decidedBy = leave.status === 'approved' ? leave.approvedBy : leave.updatedBy;
    const decidedAt = leave.status === 'approved' ? leave.approvedAt : leave.updatedAt;
    const entry = {
      action: 'reopened' as const,
      from: leave.status,
      at: now,
      by: context.userId,
      ...(decidedBy && { decidedBy }),
      ...(decidedAt && { decidedAt }),
      ...(leave.rejectionReason && { rejectionReason: leave.rejectionReason }),
      ...(dto.note && { note: dto.note }),
    };
    const updated = await this.writeIfUnchanged(
      client,
      context,
      LeaveKeyBuilder.leave(staffId, leaveId),
      'SET #status = :status, history = list_append(if_not_exists(history, :empty), :entry), updatedAt = :now, updatedBy = :by, #version = #version + :one REMOVE approvedBy, approvedByName, approvedAt, rejectionReason, noSecondPerson',
      { ':status': 'pending', ':empty': [], ':entry': [entry], ':now': now, ':by': context.userId, ':one': 1, ':was': leave.status },
      '#status = :was',
      { '#status': 'status', '#version': 'version' },
    );
    this.logger.log(`Leave reopened: ${leaveId}`);
    return this.toLeaveResponse(updated);
  }

  /** Replaces the per-period cover. A period left out falls back to the request's `substituteStaffId`. */
  async setClassCover(
    staffId: string,
    leaveId: string,
    dto: SetLeaveClassCoverDto,
    context: RequestContext,
  ): Promise<LeaveRequestResponseDto> {
    await this.assertLeaveSheetsOn(context);
    const { client, leave } = await this.requireLeave(staffId, leaveId, context);
    if (leave.status !== 'pending' && leave.status !== 'approved') {
      throw new ConflictException({ code: 'LEAVE_STATUS_CONFLICT', message: `A ${leave.status} request takes no cover`, meta: { status: leave.status } });
    }
    const outside = dto.items.find((i) => i.date < leave.startDate.slice(0, 10) || i.date > leave.endDate.slice(0, 10));
    if (outside) {
      throw new BadRequestException({ code: 'LEAVE_COVER_DATE_OUTSIDE', message: 'Cover must fall on a day of the leave', meta: { date: outside.date } });
    }
    const names = new Map<string, string>();
    for (const id of new Set(dto.items.map((i) => i.substituteStaffId))) {
      names.set(id, (await this.resolveSubstitute(client, id, staffId, leave.schoolId, context)).name);
    }
    const classCover = dto.items.map((i) => ({ ...i, substituteName: names.get(i.substituteStaffId) }));
    const updated = await this.writeIfUnchanged(
      client,
      context,
      LeaveKeyBuilder.leave(staffId, leaveId),
      'SET classCover = :cover, updatedAt = :now, updatedBy = :by, #version = #version + :one',
      { ':cover': classCover, ':now': new Date().toISOString(), ':by': context.userId, ':one': 1, ':was': leave.status, ':seen': dto.expectedUpdatedAt },
      '#status = :was AND updatedAt = :seen',
      { '#status': 'status', '#version': 'version' },
    );
    return this.toLeaveResponse(updated);
  }

  /** Reopening a turned-down request must not leave two open ones for the same days. */
  private async assertNotAskedAgain(client: DynamoDBDocumentClient, leave: Leave, context: RequestContext): Promise<void> {
    const { items } = await this.dynamoDBClient.queryFilled<Leave>(client, context.tenantId, LeaveKeyBuilder.leavesPrefix(leave.staffId), {
      match: (other) => other.leaveId !== leave.leaveId
        && other.status !== 'rejected' && other.status !== 'cancelled'
        && other.leaveType === leave.leaveType && other.startDate === leave.startDate && other.endDate === leave.endDate
        && other.durationType === leave.durationType && other.hours === leave.hours,
      limit: 1,
    });
    if (items[0]) {
      throw new ConflictException({
        code: 'LEAVE_ALREADY_REQUESTED',
        message: 'These days have been asked for again since',
        meta: { leaveId: items[0].leaveId, status: items[0].status },
      });
    }
  }

  private async assertLeaveSheetsOn(context: RequestContext): Promise<void> {
    if (!(await academicFlagOn('acadStaffLeaveSheets', context.tenantId))) {
      throw new NotFoundException({ code: 'LEAVE_SHEETS_DISABLED', message: 'This is not turned on for this school' });
    }
  }

  private async requireLeave(staffId: string, leaveId: string, context: RequestContext) {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const leave = await this.dynamoDBClient.getItem<Leave>(client, context.tenantId, LeaveKeyBuilder.leave(staffId, leaveId));
    if (!leave) throw new NotFoundException('Leave request not found');
    return { client, leave };
  }

  private async writeIfUnchanged(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    key: string,
    update: string,
    values: Record<string, unknown>,
    condition: string,
    names: Record<string, string>,
  ): Promise<Leave> {
    try {
      return await this.dynamoDBClient.updateItem<Leave>(client, context.tenantId, key, update, values, condition, names);
    } catch (err) {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
        throw new ConflictException({ code: 'LEAVE_CHANGED', message: 'The request changed meanwhile; read it again and retry' });
      }
      throw err;
    }
  }

  // ============================================
  // Saves sent twice (a lost answer)
  // ============================================

  /**
   * The id of a request is made from what is asked, so the same ask sent again
   * lands on the same row, also when both arrive at once. A turned-down or
   * cancelled one frees the next id.
   */
  private async sameLeave(
    client: DynamoDBDocumentClient,
    staffId: string,
    dto: CreateLeaveRequestDto,
    context: RequestContext,
  ): Promise<{ leaveId: string; existing?: Leave }> {
    const asked = [context.tenantId, staffId, dto.leaveType, dto.startDate, dto.endDate, dto.durationType, dto.hours ?? ''].join('|');
    for (let n = 0; n < SAME_LEAVE_MAX; n += 1) {
      const leaveId = uuidv5(`${asked}|${n}`, LEAVE_ID_NAMESPACE);
      const row = await this.dynamoDBClient.getItem<Leave>(client, context.tenantId, LeaveKeyBuilder.leave(staffId, leaveId));
      if (!row) return { leaveId };
      if (row.status !== 'rejected' && row.status !== 'cancelled') return { leaveId, existing: row };
    }
    throw new ConflictException({ code: 'LEAVE_ASKED_TOO_OFTEN', message: 'These days have been asked for too many times' });
  }

  /** The stored request answers its own repeat; one that says something else is refused. */
  private answerRepeat(existing: Leave, dto: CreateLeaveRequestDto): LeaveRequestResponseDto {
    const differs = (['reason', 'notes', 'substituteStaffId', 'coverageNotes', 'documentUrl', 'documentFileName'] as const)
      .some((field) => dto[field] !== undefined && dto[field] !== existing[field])
      || (dto.emergencyContact !== undefined && (['name', 'phone', 'email'] as const)
        .some((field) => dto.emergencyContact![field] !== existing.emergencyContact?.[field]));
    if (differs) {
      throw new ConflictException({
        code: 'LEAVE_ALREADY_REQUESTED',
        message: 'Leave of this type for these days is already recorded',
        meta: { leaveId: existing.leaveId, status: existing.status },
      });
    }
    return this.toLeaveResponse(existing);
  }

  private repeatedApproval(leave: Leave, dto: ApproveLeaveDto): LeaveRequestResponseDto {
    if (leave.status === 'approved' && (!dto.substituteStaffId || dto.substituteStaffId === leave.substituteStaffId)) {
      return this.toLeaveResponse(leave);
    }
    throw new BadRequestException('Only pending leave requests can be approved');
  }

  private repeatedRejection(leave: Leave, dto: RejectLeaveDto): LeaveRequestResponseDto {
    if (leave.status === 'rejected' && leave.rejectionReason === dto.rejectionReason) return this.toLeaveResponse(leave);
    throw new BadRequestException('Only pending leave requests can be rejected');
  }

  /** Writes an answer only if the request is still pending; otherwise returns it as it now is. */
  /** Queued for the outbox sweep, which tells academics. The decision stands if this fails. */
  private async queueDecisionNotice(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    leave: Leave,
    decision: 'approved' | 'declined',
  ): Promise<void> {
    try {
      const { schoolId, staffId, leaveId } = leave;
      await this.dynamoDBClient.putItem(client, newOutboxItem<StaffLeaveDecidedPayload>(context.tenantId, STAFF_LEAVE_DECIDED, { schoolId, staffId, leaveId, decision }, new Date()));
    } catch (err) {
      this.logger.error('Failed to queue the leave decision notice', err);
    }
  }

  private async answerPending(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    key: string,
    update: string,
    values: Record<string, unknown>,
  ): Promise<{ written: boolean; leave: Leave }> {
    try {
      const leave = await this.dynamoDBClient.updateItem<Leave>(
        client, context.tenantId, key, update, values, '#status = :pending', { '#status': 'status', '#version': 'version' },
      );
      return { written: true, leave };
    } catch (err) {
      if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
      const leave = await this.dynamoDBClient.getItem<Leave>(client, context.tenantId, key);
      if (!leave) throw new NotFoundException('Leave request not found');
      return { written: false, leave };
    }
  }

  // ============================================
  // Helper Methods
  // ============================================

  /**
   * Another school's view of the leave: that the person is away, and when.
   * Listed field by field so a new one is not shared by default. The type is
   * required by the response, so it is always `other`.
   */
  private toAwayResponse(leave: Leave): LeaveRequestResponseDto {
    return {
      leaveId: leave.leaveId,
      staffId: leave.staffId,
      staffName: leave.staffName,
      tenantId: leave.tenantId,
      schoolId: leave.schoolId,
      leaveType: 'other',
      startDate: leave.startDate,
      endDate: leave.endDate,
      durationType: leave.durationType,
      hours: leave.hours,
      totalDays: leave.totalDays,
      totalHours: leave.totalHours,
      status: leave.status,
      createdAt: leave.createdAt,
      updatedAt: leave.updatedAt,
    };
  }

  private toLeaveResponse(leave: Leave): LeaveRequestResponseDto {
    return {
      leaveId: leave.leaveId,
      staffId: leave.staffId,
      staffName: leave.staffName,
      tenantId: leave.tenantId,
      schoolId: leave.schoolId,
      schoolName: leave.schoolName,
      leaveType: leave.leaveType,
      startDate: leave.startDate,
      endDate: leave.endDate,
      durationType: leave.durationType,
      hours: leave.hours,
      totalDays: leave.totalDays,
      totalHours: leave.totalHours,
      reason: leave.reason,
      notes: leave.notes,
      documentUrl: leave.documentUrl,
      status: leave.status,
      approvedBy: leave.approvedBy,
      approvedByName: leave.approvedByName,
      approvedAt: leave.approvedAt,
      rejectionReason: leave.rejectionReason,
      substituteStaffId: leave.substituteStaffId,
      substituteStaffName: leave.substituteStaffName,
      coverageNotes: leave.coverageNotes,
      classCover: leave.classCover,
      history: leave.history,
      emergencyContact: leave.emergencyContact,
      createdAt: leave.createdAt,
      updatedAt: leave.updatedAt,
    };
  }
}
