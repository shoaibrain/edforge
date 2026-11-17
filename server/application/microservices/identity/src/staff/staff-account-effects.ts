import { Logger } from '@nestjs/common';
import { newOutboxItem, recordCoreMetric, recordIamFailure, type OutboxItem } from '@app/common-utils';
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
  reason: string;
  /** Who ran the transition; audit rows name them. */
  actorUserId: string;
  /** CORE-6.B10 — disable the login even when the USER row already says so (Cognito may still be enabled). */
  force?: boolean;
}

/** The account effects of a plan, as an outbox item; none when there are none. */
export function accountEffectsItem(
  tenantId: string,
  plan: StaffLifecyclePlanDto,
  userId: string,
  actorUserId: string,
  opts: { repair?: boolean } = {},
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

  /** Runs each effect in order; each is safe to repeat. Throws on failure so the outbox retries. */
  async apply(tenantId: string, payload: StaffAccountEffectsPayload, context: RequestContext): Promise<void> {
    const ctx: RequestContext = { ...context, tenantId, userId: payload.actorUserId };
    const client = await this.ddb.getClient(tenantId, ctx.jwtToken);
    const read = () => this.ddb.getItem<User>(client, tenantId, EntityKeyBuilder.user(payload.userId));
    let user = await read();
    if (!user) {
      this.logger.warn({ action: 'staff_account_effects.no_user', staffId: payload.staffId });
      return;
    }
    for (const effect of ORDER.filter((e) => payload.effects.includes(e))) {
      try {
        if (effect === 'demote_tenant_admin' && user.globalRole === 'TenantAdmin') {
          await this.users.changeGlobalRole(payload.userId, 'TenantUser', ctx);
        } else if (effect === 'end_sessions') {
          await this.auth.invalidateAllUserSessions(tenantId, payload.userId, user.cognitoUsername, payload.reason);
        } else if (effect === 'disable_login' && (payload.force || user.status !== payload.disabledStatus)) {
          await this.users.updateUser(payload.userId, { status: payload.disabledStatus } as never, ctx);
        } else if (effect === 'enable_login' && user.status !== 'active') {
          await this.users.updateUser(payload.userId, { status: 'active' } as never, ctx);
        }
      } catch (err: unknown) {
        recordIamFailure('LifecycleEffectFailed', 'identity', { effect, reason: payload.reason });
        throw err;
      }
      user = (await read()) ?? user;
    }
    recordCoreMetric('StaffAccountEffectsApplied', { service: 'identity', reason: payload.reason });
    this.logger.log({ action: 'staff_account_effects.applied', staffId: payload.staffId, effects: payload.effects });
  }
}
