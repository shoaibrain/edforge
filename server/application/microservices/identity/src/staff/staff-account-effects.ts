import { Logger } from '@nestjs/common';
import { newOutboxItem, recordCoreMetric, recordIamFailure, type OutboxItem } from '@app/common-utils';
import {
  StaffKeyBuilder,
  type EmploymentStatus,
  type Staff,
} from '../common/entities/staff.entity';
import type { StaffLifecyclePlanDto } from '@aibrains/shared-types';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { User } from '../common/entities/user.entity';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { UsersService } from '../users/users.service';
import type { AuthService } from '../auth/auth.service';

/**
 * CORE-6.B04 (LC-01; POL-02) — the account side of a staff lifecycle
 * transition: demote a TenantAdmin, end every session, disable or re-enable
 * the login. It rides the status write as an outbox item, so a failure is
 * retried instead of lost.
 */
export const STAFF_ACCOUNT_EFFECTS = 'STAFF_ACCOUNT_EFFECTS';

export type AccountEffect = 'demote_tenant_admin' | 'end_sessions' | 'disable_login' | 'enable_login';

/** The order the effects run in: a demotion first (a disabled user cannot be demoted). */
const ORDER: AccountEffect[] = ['demote_tenant_admin', 'end_sessions', 'disable_login', 'enable_login'];

export interface StaffAccountEffectsPayload extends Record<string, unknown> {
  staffId: string;
  userId: string;
  effects: AccountEffect[];
  /** The USER status a disabled login gets: `suspended` for a suspension, `inactive` for an ended employment. */
  disabledStatus: 'suspended' | 'inactive';
  /** Target employmentStatus of the transition that produced this item (fences stale retries). */
  expectedStatus?: EmploymentStatus;
  /** Unique transition id stamped onto `STAFF` in the same transaction (prevents A-B-A races). */
  transitionId?: string;
  reason: string;
  /** Who ran the transition; audit rows name them. */
  actorUserId: string;
  /** CORE-6.B10 — disable the login even when the USER row already says so (Cognito may still be enabled). */
  force?: boolean;
}

const ENDED_EMPLOYMENT_STATUSES: ReadonlySet<EmploymentStatus> = new Set(['terminated', 'resigned', 'retired']);

function inferExpectedStatusFromReason(reason: string): EmploymentStatus | undefined {
  if (!reason.startsWith('employment_')) return undefined;
  return reason.slice('employment_'.length) as EmploymentStatus;
}

/** The account effects of a plan, as an outbox item; none when there are none. */
export function accountEffectsItem(
  tenantId: string,
  plan: StaffLifecyclePlanDto,
  userId: string,
  actorUserId: string,
  opts: { repair?: boolean; transitionId?: string } = {},
): OutboxItem<StaffAccountEffectsPayload> | undefined {
  const effects = plan.effects
    .filter((e): e is Extract<typeof e, { kind: AccountEffect }> => (ORDER as string[]).includes(e.kind))
    .map((e) => e.kind as AccountEffect);
  if (!effects.length) return undefined;
  return newOutboxItem<StaffAccountEffectsPayload>(tenantId, STAFF_ACCOUNT_EFFECTS, {
    staffId: plan.staffId,
    userId,
    effects,
    disabledStatus: plan.to === 'suspended' ? 'suspended' : 'inactive',
    expectedStatus: plan.to as EmploymentStatus,
    ...(opts.transitionId && { transitionId: opts.transitionId }),
    reason: opts.repair ? 'staff_lifecycle_repair' : `employment_${plan.to}`,
    actorUserId,
    ...(opts.repair && { force: true }),
  });
}

export class StaffAccountEffects {
  private readonly logger = new Logger(StaffAccountEffects.name);

  constructor(
    private readonly ddb: DynamoDBClientService,
    private readonly users: Pick<UsersService, 'changeGlobalRole' | 'updateUser'>,
    private readonly auth: Pick<AuthService, 'invalidateAllUserSessions'>,
  ) {}

  private async verifyCurrentTransition(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    tenantId: string,
    payload: StaffAccountEffectsPayload,
  ): Promise<{ ok: true } | { ok: false; reason: string; currentStatus?: EmploymentStatus }> {
    const staff = await this.ddb.getItem<Staff>(client, tenantId, StaffKeyBuilder.staff(payload.staffId), true);
    if (!staff) {
      return payload.transitionId || payload.expectedStatus
        ? { ok: false, reason: 'staff_missing' }
        : { ok: true };
    }
    if (staff.userId !== payload.userId) {
      return { ok: false, reason: 'user_unlinked_or_reassigned', currentStatus: staff.employmentStatus };
    }
    if (payload.transitionId && staff.employmentTransitionId !== payload.transitionId) {
      return { ok: false, reason: 'superseded_transition', currentStatus: staff.employmentStatus };
    }
    const expected = payload.expectedStatus ?? inferExpectedStatusFromReason(payload.reason);
    if (expected && staff.employmentStatus !== expected) {
      return { ok: false, reason: 'status_changed', currentStatus: staff.employmentStatus };
    }
    if (!expected && payload.reason === 'staff_lifecycle_repair' && !ENDED_EMPLOYMENT_STATUSES.has(staff.employmentStatus)) {
      return { ok: false, reason: 'repair_status_changed', currentStatus: staff.employmentStatus };
    }
    return { ok: true };
  }

  /** Runs each effect in order; each is safe to repeat. Skips if superseded; throws on failure so the outbox retries. */
  async apply(tenantId: string, payload: StaffAccountEffectsPayload, context: RequestContext): Promise<void> {
    const ctx: RequestContext = { ...context, tenantId, userId: payload.actorUserId };
    const client = await this.ddb.getClient(tenantId, ctx.jwtToken);
    const readUser = () => this.ddb.getItem<User>(client, tenantId, EntityKeyBuilder.user(payload.userId), true);

    const check = await this.verifyCurrentTransition(client, tenantId, payload);
    if (check.ok === false) {
      this.logger.warn({
        action: 'staff_account_effects.stale_skipped',
        staffId: payload.staffId,
        reason: payload.reason,
        skipReason: check.reason,
        expectedStatus: payload.expectedStatus,
        currentStatus: check.currentStatus,
      });
      recordCoreMetric('StaffAccountEffectsSkipped', { service: 'identity', reason: check.reason });
      return;
    }

    let user = await readUser();
    if (!user) {
      this.logger.warn({ action: 'staff_account_effects.no_user', staffId: payload.staffId });
      return;
    }
    for (const effect of ORDER.filter((e) => payload.effects.includes(e))) {
      // Re-verify before every effect so an intervening reinstatement during Cognito I/O never commits stale disable/demote.
      const recheck = await this.verifyCurrentTransition(client, tenantId, payload);
      if (recheck.ok === false) {
        this.logger.warn({
          action: 'staff_account_effects.stale_skipped',
          staffId: payload.staffId,
          effect,
          reason: payload.reason,
          skipReason: recheck.reason,
          expectedStatus: payload.expectedStatus,
          currentStatus: recheck.currentStatus,
        });
        recordCoreMetric('StaffAccountEffectsSkipped', { service: 'identity', reason: recheck.reason });
        return;
      }
      const previousUserStatus = user.status;
      let mutatedStatus = false;
      try {
        if (effect === 'demote_tenant_admin' && user.globalRole === 'TenantAdmin') {
          await this.users.changeGlobalRole(payload.userId, 'TenantUser', ctx);
        } else if (effect === 'end_sessions') {
          await this.auth.invalidateAllUserSessions(tenantId, payload.userId, user.cognitoUsername, payload.reason);
        } else if (effect === 'disable_login' && (payload.force || user.status !== payload.disabledStatus)) {
          await this.users.updateUser(payload.userId, { status: payload.disabledStatus } as never, ctx);
          mutatedStatus = true;
        } else if (effect === 'enable_login' && (payload.force || user.status !== 'pending')) {
          await this.users.updateUser(payload.userId, { status: 'active' } as never, ctx);
          mutatedStatus = true;
        }
      } catch (err: unknown) {
        recordIamFailure('LifecycleEffectFailed', 'identity', { effect, reason: payload.reason });
        throw err;
      }
      if (mutatedStatus) {
        const postCheck = await this.verifyCurrentTransition(client, tenantId, payload);
        if (postCheck.ok === false) {
          await this.reconcileStatusAfterRace(client, tenantId, payload, effect, previousUserStatus, ctx, readUser);
          this.logger.warn({
            action: 'staff_account_effects.stale_reconciled',
            staffId: payload.staffId,
            effect,
            reason: payload.reason,
            skipReason: postCheck.reason,
            currentStatus: postCheck.currentStatus,
          });
          recordCoreMetric('StaffAccountEffectsSkipped', { service: 'identity', reason: postCheck.reason });
          return;
        }
      }
      user = (await readUser()) ?? user;
    }
    recordCoreMetric('StaffAccountEffectsApplied', { service: 'identity', reason: payload.reason });
    this.logger.log({ action: 'staff_account_effects.applied', staffId: payload.staffId, effects: payload.effects });
  }

  /**
   * When a concurrent transition or unlink supersedes this effect while `updateUser`
   * was in flight, converge USER status to match the authoritative STAFF state.
   */
  private async reconcileStatusAfterRace(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    tenantId: string,
    payload: StaffAccountEffectsPayload,
    effect: AccountEffect,
    previousUserStatus: User['status'] | undefined,
    ctx: RequestContext,
    readUser: () => Promise<User | null>,
  ): Promise<void> {
    for (let round = 0; round < 3; round++) {
      const currentStaff = await this.ddb.getItem<Staff>(client, tenantId, StaffKeyBuilder.staff(payload.staffId), true);
      const currentUser = await readUser();
      if (!currentUser) return;

      if (!currentStaff || currentStaff.userId !== payload.userId) {
        if (effect === 'disable_login' && previousUserStatus === 'active' && currentUser.status !== 'active' && currentUser.status !== 'pending') {
          await this.users.updateUser(payload.userId, { status: 'active' } as never, ctx);
        } else if (effect === 'enable_login' && (previousUserStatus === 'suspended' || previousUserStatus === 'inactive') && currentUser.status !== previousUserStatus) {
          await this.users.updateUser(payload.userId, { status: previousUserStatus } as never, ctx);
        }
        return;
      }

      if (currentStaff.employmentStatus === 'active' || currentStaff.employmentStatus === 'on_leave') {
        if (currentUser.status !== 'active' && currentUser.status !== 'pending') {
          await this.users.updateUser(payload.userId, { status: 'active' } as never, ctx);
        }
      } else if (currentStaff.employmentStatus === 'suspended') {
        if (currentUser.status !== 'suspended') {
          await this.auth.invalidateAllUserSessions(tenantId, payload.userId, currentUser.cognitoUsername, 'employment_suspended');
          await this.users.updateUser(payload.userId, { status: 'suspended' } as never, ctx);
        }
      } else if (ENDED_EMPLOYMENT_STATUSES.has(currentStaff.employmentStatus)) {
        if (effect === 'enable_login' && previousUserStatus === 'inactive' && currentUser.status !== 'inactive') {
          await this.auth.invalidateAllUserSessions(tenantId, payload.userId, currentUser.cognitoUsername, `employment_${currentStaff.employmentStatus}`);
          await this.users.updateUser(payload.userId, { status: 'inactive' } as never, ctx);
        }
        return;
      }

      const settledStaff = await this.ddb.getItem<Staff>(client, tenantId, StaffKeyBuilder.staff(payload.staffId), true);
      if (
        settledStaff
        && settledStaff.userId === currentStaff.userId
        && settledStaff.employmentStatus === currentStaff.employmentStatus
        && settledStaff.employmentTransitionId === currentStaff.employmentTransitionId
      ) {
        return;
      }
    }
  }
}
