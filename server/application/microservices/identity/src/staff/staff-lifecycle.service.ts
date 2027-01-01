import { AcademicsSectionUsageReaderService } from '../common/services/academics-section-usage-reader.service';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { StaffLifecycleEffect, StaffLifecyclePlanDto, StaffScheduledChangeDto, UpdateEmploymentStatusDto } from '@aibrains/shared-types';
import { localIsoDate, type OutboxItem } from '@app/common-utils';
import { v4 as uuid } from 'uuid';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { StaffKeyBuilder, type EmploymentStatus, type Staff } from '../common/entities/staff.entity';
import { STAFF_SCHOOL_ROLES, effectiveGrants, type RoleAssignment } from '../common/entities/role-assignment.entity';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { RoleSyncService } from '../roles/role-sync.service';
import { StaffAssignmentService } from './staff-assignment.service';
import { IdentityOutbox } from '../common/services/identity-outbox';
import { UsersService } from '../users/users.service';
import { AuthService } from '../auth/auth.service';
import { StaffAccountEffects, accountEffectsItem } from './staff-account-effects';
import { StaffStatusEventPublisher, staffStatusChangedItem } from './staff-status-event';
import { staffLifecycleOutboxHandlers } from './staff-lifecycle-outbox';
import { scheduledTransitionItem, scheduledTransitionKey, scheduledTransitionPut, type StaffLifecycleScheduledPayload } from './staff-lifecycle-schedule';
import { createEmploymentHistoryEntity } from '../common/entities/staff-employment-history.entity';
import { peopleAuditRow } from '../common/services/people-audit.service';
import type { WorkspaceSettings } from '../common/entities/workspace-settings.entity';

/**
 * CORE-6.B01 (LC-04, LC-06; POL-02) — the staff employment transition table.
 *
 * Pure: given the staff member, the user's live grants and the target
 * status, it says which transitions are allowed and what each one does. The
 * lifecycle command (6.B02 onwards) loads the inputs, shows the plan on a dry
 * run and executes it otherwise.
 *
 * POL-02 recommended default (A, not yet signed):
 * - ending employment (terminated, resigned, retired) ends the active
 *   assignments and the staff grants on the effective date, keeps every other
 *   grant (a guardian's Parent), always ends sessions, always demotes a
 *   TenantAdmin, and disables the login only when no other grant remains;
 * - `suspended` disables the login and ends sessions, keeping grants;
 * - `on_leave` changes no access;
 * - returning to `active` from `suspended` re-enables the login; rehire from
 *   an ended employment clears the termination and re-enables the login, and
 *   access comes back only with a new assignment.
 * Option B disables the login on ending employment even when other grants
 * remain.
 */

export const ENDED_EMPLOYMENT: ReadonlySet<EmploymentStatus> = new Set(['terminated', 'resigned', 'retired']);

/** Allowed targets from each status. Ended employment only rehires. */
export const TRANSITIONS: Readonly<Record<EmploymentStatus, readonly EmploymentStatus[]>> = {
  active: ['terminated', 'resigned', 'retired', 'suspended', 'on_leave'],
  on_leave: ['active', 'terminated', 'resigned', 'retired', 'suspended'],
  suspended: ['active', 'terminated', 'resigned', 'retired'],
  terminated: ['active'],
  resigned: ['active'],
  retired: ['active'],
};

export type Pol02Option = 'A' | 'B';

export interface LifecycleAssignment {
  schoolId: string;
  role: string;
  endDate?: string;
}

/** A live grant the staff member's user holds, at any school. */
export interface LifecycleGrant {
  schoolId: string;
  role: string;
  source: string;
}

export interface LifecycleInput {
  staffId: string;
  from: EmploymentStatus;
  to: EmploymentStatus;
  effectiveDate: string;
  /** Today in the tenant's calendar, YYYY-MM-DD. */
  today: string;
  assignments: LifecycleAssignment[];
  /** Absent when the staff member has no linked login. */
  account?: { globalRole?: string; grants: LifecycleGrant[] };
  option?: Pol02Option;
}

export type LifecyclePlanResult =
  | { ok: true; plan: StaffLifecyclePlanDto }
  | { ok: false; code: 'NO_CHANGE' | 'INVALID_TRANSITION'; allowed: readonly EmploymentStatus[] };

/**
 * A grant ending employment removes: any grant of a staff-only role, whatever
 * granted it (a staff sync, an admin, a legacy row), as role sync ends them.
 * A guardian's Parent or a Student grant is never one.
 */
export function isEmploymentGrant(g: LifecycleGrant): boolean {
  return (STAFF_SCHOOL_ROLES as ReadonlySet<string>).has(g.role);
}

export function planTransition(input: LifecycleInput): LifecyclePlanResult {
  const allowed = TRANSITIONS[input.from] ?? [];
  if (input.from === input.to) return { ok: false, code: 'NO_CHANGE', allowed };
  if (!allowed.includes(input.to)) return { ok: false, code: 'INVALID_TRANSITION', allowed };

  const effects: StaffLifecycleEffect[] = [];
  const account = input.account;

  if (ENDED_EMPLOYMENT.has(input.to)) {
    for (const a of input.assignments) {
      if (!a.endDate || a.endDate > input.effectiveDate) {
        effects.push({ kind: 'end_assignment', schoolId: a.schoolId, role: a.role, endDate: input.effectiveDate });
      }
    }
    if (account) {
      const kept = account.grants.filter((g) => !isEmploymentGrant(g));
      for (const g of account.grants.filter(isEmploymentGrant)) effects.push({ kind: 'remove_staff_grant', schoolId: g.schoolId, role: g.role });
      for (const g of kept) effects.push({ kind: 'keep_grant', schoolId: g.schoolId, role: g.role, source: g.source });
      effects.push({ kind: 'end_sessions' });
      if (input.option === 'B' || kept.length === 0) effects.push({ kind: 'disable_login' });
      if (account.globalRole === 'TenantAdmin') effects.push({ kind: 'demote_tenant_admin' });
    }
  } else if (input.to === 'suspended') {
    if (account) {
      effects.push({ kind: 'end_sessions' });
      effects.push({ kind: 'disable_login' });
    }
  } else if (input.to === 'active') {
    if (ENDED_EMPLOYMENT.has(input.from)) effects.push({ kind: 'clear_termination' });
    if (account && (input.from === 'suspended' || ENDED_EMPLOYMENT.has(input.from))) effects.push({ kind: 'enable_login' });
  }

  return {
    ok: true,
    plan: {
      staffId: input.staffId,
      from: input.from,
      to: input.to,
      effectiveDate: input.effectiveDate,
      scheduled: input.effectiveDate > input.today,
      effects,
    },
  };
}

/** POL-02 option in force: the recommended default until the decision is signed. */
export const POL02_OPTION: Pol02Option = 'A';

/** A STAFF_ASSIGNMENT row, as the lifecycle reads it. */
interface AssignmentRow {
  assignmentId: string;
  schoolId: string;
  role: string;
  endDate?: string;
  assignmentStatus?: string;
}

/** What `execute` did: ran the transition now, or scheduled it for its effective date. */
export type LifecycleExecution =
  | { outcome: 'applied'; plan: StaffLifecyclePlanDto; staff: Staff }
  | { outcome: 'scheduled'; plan: StaffLifecyclePlanDto; scheduledId: string };

/** What a transition acts on, loaded once. */
export interface LifecycleSubject {
  staff: Staff;
  assignments: Array<LifecycleAssignment & { assignmentId?: string }>;
  account?: { userId: string; globalRole?: string; grants: LifecycleGrant[]; roleRows: RoleAssignment[] };
}

/**
 * CORE-6.B02 — the staff lifecycle command. `plan` loads the staff member,
 * the assignments still open (STAFF_ASSIGNMENT rows, and the legacy embedded
 * assignments at schools without one) and the linked user's live grants,
 * then asks the transition table what the change does. An invalid change is
 * 409 with the statuses that are allowed.
 */
@Injectable()
export class StaffLifecycleService {
  private readonly logger = new Logger(StaffLifecycleService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly roleSync: RoleSyncService,
    private readonly assignments: StaffAssignmentService,
    @Optional() private readonly moduleRef?: ModuleRef,
    @Optional() private readonly events: StaffStatusEventPublisher = new StaffStatusEventPublisher(),
    @Optional() private readonly sectionReader?: AcademicsSectionUsageReaderService,
  ) {}

  /**
   * A teacher of record on an open class cannot leave without the admin
   * seeing which classes lose their teacher (EdForge never reassigns them).
   */
  private async guardOpenClasses(staffId: string, subject: LifecycleSubject, dto: UpdateEmploymentStatusDto, context: RequestContext): Promise<void> {
    if (!ENDED_EMPLOYMENT.has(dto.employmentStatus) || dto.confirmOpenClasses === true || !this.sectionReader) return;
    const schoolIds = [...new Set(subject.assignments.map((a) => a.schoolId))];
    const sections: Array<{ schoolId: string; sectionId: string; name: string }> = [];
    for (const schoolId of schoolIds) {
      const led = await this.sectionReader.openSectionsLedBy(context.tenantId, schoolId, staffId);
      if (led === null) {
        throw new ServiceUnavailableException({ code: 'STAFF_CLASSES_UNKNOWN', message: 'Could not check which classes this person teaches; try again' });
      }
      sections.push(...led.map((s) => ({ schoolId, ...s })));
    }
    if (sections.length) {
      throw new ConflictException({
        code: 'STAFF_LEADS_OPEN_CLASSES',
        message: 'This person is teacher of record on open classes; reassign them or confirm',
        sections,
      });
    }
  }

  /** CORE-6.B04 — the account effects runner (users and auth resolved lazily, outside this module's imports). */
  accountEffects(): StaffAccountEffects {
    if (!this.moduleRef) throw new Error('account effects need the Nest module context');
    return new StaffAccountEffects(
      this.dynamoDBClient,
      this.moduleRef.get(UsersService, { strict: false }),
      this.moduleRef.get(AuthService, { strict: false }),
    );
  }

  /**
   * CORE-6.B03 (LC-01, LC-02) — run the transition. The effects come first:
   * each open STAFF_ASSIGNMENT row is ended (with its event and IEMIS audit),
   * then the user's staff roles go while every other grant stays. The status
   * is written last, conditioned on the status the plan was made from, and
   * also ends the legacy embedded assignments it covers. A failure before
   * the status write leaves the old status in place, so the same request can
   * be repeated: an ended row and an already-removed role are no-ops.
   */
  async execute(
    staffId: string,
    dto: UpdateEmploymentStatusDto,
    context: RequestContext,
    now: Date = new Date(),
    opts: { scheduledRun?: boolean } = {},
  ): Promise<LifecycleExecution> {
    const subject = await this.load(staffId, context);
    if (!opts.scheduledRun) await this.guardOpenClasses(staffId, subject, dto, context);
    const timeZone = await this.timeZone(context);
    const plan = await this.planFor(subject, dto, now, timeZone);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    if (plan.scheduled) return this.schedule(client, subject, dto, plan, context, now, timeZone);
    // CORE-6.B04 — the account effects ride the status write, fenced by the transition id.
    const transitionId = uuid();
    const accountItem = subject.account
      ? accountEffectsItem(context.tenantId, plan, subject.account.userId, context.userId, { transitionId })
      : undefined;
    if (accountItem && subject.account?.userId === context.userId) {
      throw new ConflictException({ code: 'SELF_LIFECYCLE_FORBIDDEN', message: 'Another TenantAdmin must change your own employment status' });
    }

    await this.endAccess(subject, plan, `employment_${dto.employmentStatus}`, context);
    const outboxItems = [staffStatusChangedItem(context.tenantId, plan), ...(accountItem ? [accountItem] : [])];
    const updated = await this.writeStatus(client, subject, dto, plan, context, outboxItems, { executedAt: opts.scheduledRun ? now.toISOString() : undefined, transitionId });
    await this.deliver(outboxItems, context);
    this.logger.log(`Staff employment status: ${staffId} ${plan.from} → ${plan.to} (${plan.effects.length} effect(s))`);
    return { outcome: 'applied', plan, staff: updated };
  }

  /**
   * CORE-6.B10 (LC-01; R3/R6) — finish what an ended employment implies for a
   * staff member who still has access: the transition table's effects for
   * reaching the current status, dated today, account effects included. The
   * status and termination fields stay as they are; the write
   * is conditioned on the status, with a history and a STAFF_LIFECYCLE_REPAIRED
   * audit row. Any other status is 409 STAFF_EMPLOYMENT_NOT_ENDED.
   */
  async repair(staffId: string, context: RequestContext, opts: { dryRun?: boolean } = {}, now: Date = new Date()): Promise<{ outcome: 'planned' | 'applied'; plan: StaffLifecyclePlanDto }> {
    const subject = await this.load(staffId, context);
    const status = subject.staff.employmentStatus;
    if (!ENDED_EMPLOYMENT.has(status)) {
      throw new ConflictException({ code: 'STAFF_EMPLOYMENT_NOT_ENDED', message: 'Only a staff member whose employment has ended is repaired' });
    }
    const today = localIsoDate(await this.timeZone(context), now);
    const result = planTransition({
      staffId,
      from: 'active',
      to: status,
      effectiveDate: today,
      today,
      assignments: subject.assignments,
      account: subject.account && { globalRole: subject.account.globalRole, grants: subject.account.grants },
      option: POL02_OPTION,
    });
    if (result.ok === false) throw new Error(`no repair plan for ${status}`);
    const plan: StaffLifecyclePlanDto = { ...result.plan, from: status };
    if (opts.dryRun) return { outcome: 'planned', plan };

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const transitionId = uuid();
    const accountItem = subject.account
      ? accountEffectsItem(context.tenantId, plan, subject.account.userId, context.userId, { repair: true, transitionId })
      : undefined;
    await this.endAccess(subject, plan, 'staff_lifecycle_repair', context);
    const items = accountItem ? [accountItem] : [];
    await this.writeStatus(client, subject, { employmentStatus: status, effectiveDate: today, reason: 'lifecycle repair' } as UpdateEmploymentStatusDto, plan, context, items, { repair: true, transitionId });
    await this.deliver(items, context);
    this.logger.log(`Staff lifecycle repaired: ${staffId} ${status} (${plan.effects.length} effect(s))`);
    return { outcome: 'applied', plan };
  }

  /**
   * Ends each open STAFF_ASSIGNMENT row the plan names (an already-ended row
   * is a no-op), then the user's staff roles; every other grant stays.
   */
  private async endAccess(subject: LifecycleSubject, plan: StaffLifecyclePlanDto, reason: string, context: RequestContext): Promise<void> {
    const endedAssignmentIds = new Set<string>();
    for (const e of plan.effects) {
      if (e.kind !== 'end_assignment') continue;
      const row = subject.assignments.find(
        (a) => a.assignmentId && a.schoolId === e.schoolId && a.role === e.role && !endedAssignmentIds.has(a.assignmentId),
      ) ?? subject.assignments.find((a) => a.assignmentId && a.schoolId === e.schoolId && !endedAssignmentIds.has(a.assignmentId));
      if (!row?.assignmentId) continue;
      endedAssignmentIds.add(row.assignmentId);
      await this.assignments.endAssignment(subject.staff.staffId, row.assignmentId, e.endDate, context).catch((err: unknown) => {
        if (!(err instanceof BadRequestException)) throw err;
      });
    }
    // The plan lists live grants only. A login already switched off still holds the staff roles that
    // switching it on would restore, so ended employment always runs the removal.
    if (subject.account && ENDED_EMPLOYMENT.has(plan.to)) {
      await this.roleSync.endStaffRolesForUser(subject.account.userId, reason, context);
    }
  }

  /**
   * CORE-6.B06 — a transition dated after today: one pending schedule per
   * staff member (409 SCHEDULED_TRANSITION_PENDING for a second), audited;
   * nothing else changes until it runs.
   */
  private async schedule(
    client: DynamoDBDocumentClient,
    subject: LifecycleSubject,
    dto: UpdateEmploymentStatusDto,
    plan: StaffLifecyclePlanDto,
    context: RequestContext,
    now: Date,
    timeZone: string | undefined,
  ): Promise<LifecycleExecution> {
    const item = scheduledTransitionItem(context.tenantId, subject.staff.staffId, dto, context.userId, now, timeZone);
    const table = this.dynamoDBClient.getTableName();
    const audit = peopleAuditRow(context, {
      action: 'STAFF_EMPLOYMENT_SCHEDULED',
      target: { type: 'STAFF', id: subject.staff.staffId },
      subject: { staffId: subject.staff.staffId, ...(subject.account && { userId: subject.account.userId }) },
      before: { employmentStatus: plan.from },
      after: { employmentStatus: plan.to, effectiveDate: plan.effectiveDate },
      ...(dto.reason && { reason: dto.reason }),
    });
    try {
      await this.dynamoDBClient.transactWrite(client, [
        scheduledTransitionPut(table, item),
        { Put: { TableName: table, Item: audit, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      ]);
    } catch (err: unknown) {
      if (statusConditionFailed(err)) {
        throw new ConflictException({ code: 'SCHEDULED_TRANSITION_PENDING', message: 'A future employment change is already scheduled for this staff member' });
      }
      throw err;
    }
    this.logger.log(`Staff employment status scheduled: ${subject.staff.staffId} ${plan.from} → ${plan.to} on ${plan.effectiveDate}`);
    return { outcome: 'scheduled', plan, scheduledId: item.outboxId };
  }

  /** #1555 — the staff member's pending scheduled change, null when none is pending. 404 for an unknown staff member. */
  async scheduledChange(staffId: string, context: RequestContext): Promise<StaffScheduledChangeDto | null> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    await this.staffOr404(client, staffId, context);
    const row = await this.dynamoDBClient.getItem<OutboxItem<StaffLifecycleScheduledPayload>>(client, context.tenantId, scheduledTransitionKey(staffId));
    if (row?.status !== 'pending') return null;
    const { employmentStatus, effectiveDate, reason, notes } = row.payload.request;
    return {
      scheduledId: row.outboxId,
      employmentStatus,
      effectiveDate,
      ...(reason && { reason }),
      ...(notes && { notes }),
      createdAt: row.createdAt,
      dueAt: row.nextAttemptAt,
    };
  }

  /**
   * #1555 — cancel the pending scheduled change: the row becomes `cancelled`
   * and leaves the due index (GSI15) in the transaction that writes its
   * STAFF_EMPLOYMENT_SCHEDULE_CANCELLED audit row, so the sweep never runs it
   * and a new schedule may replace it. 404 SCHEDULED_CHANGE_NOT_FOUND when
   * none is pending; 409 SCHEDULED_CHANGE_ALREADY_APPLIED when it ran first.
   */
  async cancelScheduledChange(staffId: string, context: RequestContext, now: Date = new Date()): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const staff = await this.staffOr404(client, staffId, context);
    const key = scheduledTransitionKey(staffId);
    const notFound = () => new NotFoundException({ code: 'SCHEDULED_CHANGE_NOT_FOUND', message: 'No employment change is scheduled for this staff member' });
    const row = await this.dynamoDBClient.getItem<OutboxItem<StaffLifecycleScheduledPayload>>(client, context.tenantId, key);
    if (row?.status !== 'pending') throw notFound();

    const table = this.dynamoDBClient.getTableName();
    const audit = peopleAuditRow(context, {
      action: 'STAFF_EMPLOYMENT_SCHEDULE_CANCELLED',
      target: { type: 'STAFF', id: staffId },
      subject: { staffId, ...(staff.userId && { userId: staff.userId }) },
      before: { employmentStatus: row.payload.request.employmentStatus, effectiveDate: row.payload.request.effectiveDate },
    });
    try {
      await this.dynamoDBClient.transactWrite(client, [
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: key },
            UpdateExpression: 'SET #status = :cancelled, cancelledAt = :at REMOVE gsi15pk, gsi15sk',
            ConditionExpression: '#status = :pending',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: { ':cancelled': 'cancelled', ':pending': 'pending', ':at': now.toISOString() },
          },
        },
        { Put: { TableName: table, Item: audit, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      ]);
    } catch (err: unknown) {
      if (!statusConditionFailed(err)) throw err;
      const current = await this.dynamoDBClient.getItem<OutboxItem>(client, context.tenantId, key);
      if (current?.status === 'delivered') {
        throw new ConflictException({ code: 'SCHEDULED_CHANGE_ALREADY_APPLIED', message: 'The scheduled employment change ran before it could be cancelled' });
      }
      throw notFound();
    }
    this.logger.log(`Staff employment schedule cancelled: ${staffId}`);
  }

  private async staffOr404(client: DynamoDBDocumentClient, staffId: string, context: RequestContext): Promise<Staff> {
    const staff = await this.dynamoDBClient.getItem<Staff>(client, context.tenantId, StaffKeyBuilder.staff(staffId));
    if (!staff) throw new NotFoundException('Staff member not found');
    return staff;
  }

  /**
   * CORE-6.B08 (LC-02; POL-07 recommended default A) — archive instead of
   * delete: nothing is removed. Employment must have ended; with
   * `terminateFirst` the staff member is terminated today through the
   * lifecycle command first. Archiving sets `archivedAt` once (409
   * STAFF_ALREADY_ARCHIVED after) and writes a STAFF_ARCHIVED audit row.
   */
  async archive(staffId: string, context: RequestContext, opts: { terminateFirst?: boolean; confirmOpenClasses?: boolean } = {}, now: Date = new Date()): Promise<Staff> {
    let subject = await this.load(staffId, context);
    if (subject.staff.archivedAt) throw new ConflictException({ code: 'STAFF_ALREADY_ARCHIVED', message: 'This staff member is already archived' });
    if (!ENDED_EMPLOYMENT.has(subject.staff.employmentStatus)) {
      if (!opts.terminateFirst) {
        throw new ConflictException({
          code: 'STAFF_EMPLOYMENT_NOT_ENDED',
          message: 'Only a staff member whose employment has ended can be archived; end it first, or send ?terminate=true',
          use: 'PATCH /staff/:staffId/employment-status',
        });
      }
      await this.execute(staffId, { employmentStatus: 'terminated', effectiveDate: localIsoDate(await this.timeZone(context), now), reason: 'archived', ...(opts.confirmOpenClasses && { confirmOpenClasses: true }) } as UpdateEmploymentStatusDto, context, now);
      subject = await this.load(staffId, context);
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const table = this.dynamoDBClient.getTableName();
    const at = now.toISOString();
    const audit = peopleAuditRow(context, {
      action: 'STAFF_ARCHIVED',
      target: { type: 'STAFF', id: staffId },
      subject: { staffId, ...(subject.account && { userId: subject.account.userId }) },
      before: { employmentStatus: subject.staff.employmentStatus },
      after: { employmentStatus: subject.staff.employmentStatus, archivedAt: at },
    });
    try {
      await this.dynamoDBClient.transactWrite(client, [
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: StaffKeyBuilder.staff(staffId) },
            UpdateExpression: 'SET archivedAt = :at, archivedBy = :by, updatedAt = :at, updatedBy = :by, #version = if_not_exists(#version, :zero) + :inc',
            ConditionExpression: 'attribute_not_exists(archivedAt) AND employmentStatus = :ended',
            ExpressionAttributeNames: { '#version': 'version' },
            ExpressionAttributeValues: { ':at': at, ':by': context.userId, ':zero': 0, ':inc': 1, ':ended': subject.staff.employmentStatus },
          },
        },
        { Put: { TableName: table, Item: audit, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      ]);
    } catch (err: unknown) {
      if (statusConditionFailed(err)) throw new ConflictException({ code: 'STAFF_ALREADY_ARCHIVED', message: 'This staff member changed or was archived while this request ran' });
      throw err;
    }
    this.logger.log(`Staff archived: ${staffId}`);
    return (await this.dynamoDBClient.getItem<Staff>(client, context.tenantId, StaffKeyBuilder.staff(staffId)))!;
  }

  /** Inline delivery after commit; an item that fails stays pending for the identity outbox sweep. */
  private async deliver(items: OutboxItem[], context: RequestContext): Promise<void> {
    const outbox = new IdentityOutbox(this.dynamoDBClient);
    const handlers = staffLifecycleOutboxHandlers({
      effects: () => this.accountEffects(),
      lifecycle: () => this,
      events: this.events,
      run: (_tenantId, fn) => fn(),
      contextFor: () => context,
    });
    for (const item of items) {
      const outcome = await outbox.deliver(item, handlers).catch((err: unknown) => {
        this.logger.error(`outbox item not delivered inline: ${err instanceof Error ? err.message : String(err)}`);
        return 'retry' as const;
      });
      if (outcome !== 'delivered') this.logger.warn({ action: 'staff_lifecycle.outbox_pending', kind: item.kind, outcome, outboxKey: item.entityKey });
    }
  }

  /**
   * The status write, with exactly one history row, one people-audit row and
   * the outbox items (the event, and any account effects) in the same
   * transaction (CORE-6.B05).
   */
  private async writeStatus(
    client: DynamoDBDocumentClient,
    subject: LifecycleSubject,
    dto: UpdateEmploymentStatusDto,
    plan: StaffLifecyclePlanDto,
    context: RequestContext,
    outboxItems: OutboxItem[],
    opts: { executedAt?: string; repair?: boolean; transitionId?: string } = {},
  ): Promise<Staff> {
    const staff = subject.staff;
    const transitionId = opts.transitionId ?? uuid();
    const sets = [
      'employmentStatus = :to',
      'employmentTransitionId = :transitionId',
      'updatedAt = :now',
      'updatedBy = :by',
      '#version = if_not_exists(#version, :zero) + :inc',
    ];
    const removes: string[] = [];
    const values: Record<string, unknown> = {
      ':to': plan.to,
      ':from': plan.from,
      ':transitionId': transitionId,
      ':now': new Date().toISOString(),
      ':by': context.userId,
      ':zero': 0,
      ':inc': 1,
    };
    const names: Record<string, string> = { '#version': 'version' };

    if (ENDED_EMPLOYMENT.has(plan.to)) {
      sets.push('#status = :inactive');
      values[':inactive'] = 'inactive';
      names['#status'] = 'status';
    }
    if (ENDED_EMPLOYMENT.has(plan.to) && !opts.repair) {
      sets.push('terminationDate = :terminationDate');
      values[':terminationDate'] = plan.effectiveDate;
      if (dto.reason) {
        sets.push('terminationReason = :terminationReason');
        values[':terminationReason'] = dto.reason;
      }
    }
    if (plan.effects.some((e) => e.kind === 'clear_termination')) {
      sets.push('#status = :active');
      values[':active'] = 'active';
      names['#status'] = 'status';
      removes.push('terminationDate', 'terminationReason');
    }
    const embeddedEnds = new Set(
      plan.effects.filter((e): e is Extract<StaffLifecycleEffect, { kind: 'end_assignment' }> => e.kind === 'end_assignment').map((e) => e.schoolId),
    );
    if (staff.schoolAssignments?.some((a) => embeddedEnds.has(a.schoolId) && (!a.endDate || a.endDate > plan.effectiveDate))) {
      sets.push('schoolAssignments = :schoolAssignments');
      values[':schoolAssignments'] = staff.schoolAssignments.map((a) =>
        embeddedEnds.has(a.schoolId) && (!a.endDate || a.endDate > plan.effectiveDate) ? { ...a, endDate: plan.effectiveDate } : a);
    }

    const expr = `SET ${sets.join(', ')}${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`;
    const now = new Date().toISOString();
    const table = this.dynamoDBClient.getTableName();
    const historyId = uuid();
    // The id keeps two transitions in the same millisecond apart; the key still sorts by time.
    const history = createEmploymentHistoryEntity(context.tenantId, historyId, staff.staffId, `${now}#${historyId}`, {
      previousStatus: plan.from,
      newStatus: plan.to,
      effectiveDate: plan.effectiveDate,
      reason: dto.reason,
      notes: dto.notes,
      staffName: `${staff.firstName} ${staff.lastSurname}`,
      changedByName: context.email,
      effects: plan.effects,
      ...(opts.executedAt && { executedAt: opts.executedAt }),
      createdAt: now,
      createdBy: context.userId,
      updatedAt: now,
      updatedBy: context.userId,
      version: 1,
    });
    const audit = peopleAuditRow(context, {
      action: opts.repair ? 'STAFF_LIFECYCLE_REPAIRED' : 'STAFF_EMPLOYMENT_CHANGED',
      target: { type: 'STAFF', id: staff.staffId },
      subject: { staffId: staff.staffId, ...(subject.account && { userId: subject.account.userId }) },
      before: { employmentStatus: plan.from },
      after: { employmentStatus: plan.to, effectiveDate: plan.effectiveDate, effects: plan.effects.map((e) => e.kind) },
      ...(dto.reason && { reason: dto.reason }),
      ...(opts.repair && { actorKind: 'system' as const }),
    });
    const outbox = new IdentityOutbox(this.dynamoDBClient);
    try {
      await this.dynamoDBClient.transactWrite(client, [
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: StaffKeyBuilder.staff(staff.staffId) },
            UpdateExpression: expr,
            ConditionExpression: 'employmentStatus = :from',
            ExpressionAttributeValues: values,
            ExpressionAttributeNames: names,
          },
        },
        { Put: { TableName: table, Item: history, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        { Put: { TableName: table, Item: audit, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        ...outboxItems.map((item) => outbox.transactPut(item)),
      ]);
      return (await this.dynamoDBClient.getItem<Staff>(client, context.tenantId, StaffKeyBuilder.staff(staff.staffId)))!;
    } catch (err: unknown) {
      if (statusConditionFailed(err)) {
        throw new ConflictException({ code: 'EMPLOYMENT_STATUS_CHANGED', message: 'The employment status changed while this request ran; reload and try again' });
      }
      throw err;
    }
  }

  async plan(staffId: string, dto: UpdateEmploymentStatusDto, context: RequestContext, now: Date = new Date()): Promise<StaffLifecyclePlanDto> {
    const subject = await this.load(staffId, context);
    return this.planFor(subject, dto, now, await this.timeZone(context));
  }

  /** `today` is the tenant's calendar day (#1545): a change dated the school's today applies now. */
  async planFor(subject: LifecycleSubject, dto: UpdateEmploymentStatusDto, now: Date = new Date(), timeZone?: string): Promise<StaffLifecyclePlanDto> {
    const result = planTransition({
      staffId: subject.staff.staffId,
      from: subject.staff.employmentStatus,
      to: dto.employmentStatus,
      effectiveDate: dto.effectiveDate,
      today: localIsoDate(timeZone, now),
      assignments: subject.assignments,
      account: subject.account && { globalRole: subject.account.globalRole, grants: subject.account.grants },
      option: POL02_OPTION,
    });
    if (result.ok === false) {
      throw new ConflictException({
        code: result.code === 'NO_CHANGE' ? 'EMPLOYMENT_STATUS_UNCHANGED' : 'INVALID_EMPLOYMENT_TRANSITION',
        message: `${subject.staff.employmentStatus} → ${dto.employmentStatus} is not allowed`,
        allowed: result.allowed,
      });
    }
    return result.plan;
  }

  /** The tenant's timezone from the workspace regional settings; absent means UTC. */
  private async timeZone(context: RequestContext): Promise<string | undefined> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const settings = await this.dynamoDBClient.getItem<WorkspaceSettings>(client, context.tenantId, EntityKeyBuilder.workspaceSettings());
    return settings?.regional?.defaultTimezone;
  }

  async load(staffId: string, context: RequestContext): Promise<LifecycleSubject> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const staff = await this.dynamoDBClient.getItem<Staff>(client, context.tenantId, StaffKeyBuilder.staff(staffId));
    if (!staff) throw new NotFoundException('Staff member not found');

    const rows = (await this.queryAll<AssignmentRow>(client, context.tenantId, `STAFF#${staffId}#ASSIGN#`, 'STAFF_ASSIGNMENT'))
      .filter((a) => a.assignmentStatus === 'active');
    const rowSchools = new Set(rows.map((a) => a.schoolId));
    const assignments = [
      ...rows.map((a) => ({ assignmentId: a.assignmentId, schoolId: a.schoolId, role: a.role, endDate: a.endDate })),
      ...(staff.schoolAssignments ?? [])
        .filter((a) => !rowSchools.has(a.schoolId))
        .map((a) => ({ schoolId: a.schoolId, role: a.role, endDate: a.endDate })),
    ];

    if (!staff.userId) return { staff, assignments };
    const user = await this.dynamoDBClient.getItem<{ globalRole?: string }>(client, context.tenantId, EntityKeyBuilder.user(staff.userId));
    const now = new Date();
    const roleRows = (await this.queryAll<RoleAssignment>(client, context.tenantId, `USER#${staff.userId}#ROLE#`, 'ROLE_ASSIGNMENT'))
      .filter((r) => r.isActive && (!r.expiresAt || new Date(r.expiresAt) > now));
    const grants = roleRows.flatMap((r) => effectiveGrants(r).map((g) => ({ schoolId: r.schoolId, role: g.role, source: g.source })));
    return { staff, assignments, account: { userId: staff.userId, globalRole: user?.globalRole, grants, roleRows } };
  }

  private async queryAll<T>(client: DynamoDBDocumentClient, tenantId: string, prefix: string, entityType: string): Promise<T[]> {
    const out: T[] = [];
    let cursor: Record<string, unknown> | undefined;
    do {
      const page = await this.dynamoDBClient.query<T>(client, tenantId, prefix, 'entityType = :entityType', { ':entityType': entityType }, undefined, 500, cursor);
      out.push(...page.items);
      cursor = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString()) : undefined;
    } while (cursor);
    return out;
  }
}

/** The first transaction item lost its condition: the staff status (execute), a pending schedule (schedule, cancel). */
function statusConditionFailed(err: unknown): boolean {
  const e = err as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  if (e.name === 'ConditionalCheckFailedException') return true;
  return e.name === 'TransactionCanceledException' && e.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed';
}
