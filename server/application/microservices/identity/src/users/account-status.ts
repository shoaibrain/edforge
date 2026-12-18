import type { AccountStatus } from '@aibrains/shared-types';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import type { User } from '../common/entities/user.entity';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import type { RequestContext } from '../common/entities/base.entity';
import type { RoleAssignment } from '../common/entities/role-assignment.entity';
import { peopleAuditRow, userAuditTarget } from '../common/services/people-audit.service';

/** Cognito's default temporary-password validity: an invitation older than this can no longer be accepted. */
export const INVITE_VALID_DAYS = 7;

const DISABLED = new Set(['inactive', 'suspended', 'locked']);

/** The USER row fields the status is read from. */
export interface AccountRow {
  status?: string;
  lastLoginAt?: string;
  lastInvitedAt?: string;
  createdAt?: string;
}

/** What Cognito says about the user, where it was read. */
export interface CognitoAccountState {
  enabled?: boolean;
  userStatus?: string;
}

/**
 * CORE-8.B01 (LC-10) — the account status from the USER row and, where read,
 * Cognito: disabled (by the row or Cognito), active (signed in, or Cognito
 * confirmed a password), otherwise invited until the invitation lapses and
 * expired after.
 */
export function accountStatusOf(
  user: AccountRow,
  cognito: CognitoAccountState = {},
  now: Date = new Date(),
): AccountStatus {
  if (cognito.enabled === false || DISABLED.has(user.status ?? '')) return 'disabled';
  if (user.status === 'active' || user.lastLoginAt || cognito.userStatus === 'CONFIRMED') return 'active';
  const since = Date.parse(user.lastInvitedAt ?? user.createdAt ?? '');
  return Number.isFinite(since) && since + INVITE_VALID_DAYS * 86_400_000 <= now.getTime() ? 'expired' : 'invited';
}

/**
 * CORE-8.B01 (LC-10) — a sign-in: the last-active fields, and a pending
 * account becomes active (once, conditioned on still being pending).
 * CORE-8.B07 (DATA-04) — only on a USER row that exists: a sign-in racing
 * the first self-heal must not create a stub row without `entityType`,
 * email or role. Without one, nothing is written.
 */
export async function recordSignIn(
  ddb: Pick<DynamoDBClientService, 'updateItem'>,
  client: DynamoDBDocumentClient,
  tenantId: string,
  userId: string,
  opts: { ipAddress?: string; now?: string; onActivated?: (user: User) => Promise<void> } = {},
): Promise<User | undefined> {
  const now = opts.now ?? new Date().toISOString();
  const sets = ['lastLoginAt = :now', 'updatedAt = :now'];
  const values: Record<string, unknown> = { ':now': now };
  if (opts.ipAddress) {
    sets.push('lastLoginIp = :ip');
    values[':ip'] = opts.ipAddress;
  }
  const key = EntityKeyBuilder.user(userId);
  let user: User;
  try {
    user = await ddb.updateItem<User>(client, tenantId, key, `SET ${sets.join(', ')}`, values, 'attribute_exists(entityType)');
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return undefined;
    throw err;
  }
  if (user?.status !== 'pending') return user;
  let activated: User;
  try {
    activated = await ddb.updateItem<User>(
      client, tenantId, key,
      'SET #status = :active, activatedAt = :now',
      { ':active': 'active', ':pending': 'pending', ':now': now },
      '#status = :pending',
      { '#status': 'status' },
    );
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return user;
    throw err;
  }
  // Only the sign-in that won the pending → active condition gets here, so the hook runs once per account.
  await opts.onActivated?.(activated);
  return activated;
}

/**
 * #1886 — the `USER_JOINED` people audit rows for an account's first
 * sign-in: one per school where the user holds a live role, so a principal's
 * school-scoped read sees it, or one with no school when they hold none yet.
 */
export async function recordJoined(
  ddb: Pick<DynamoDBClientService, 'query' | 'putItem'>,
  client: DynamoDBDocumentClient,
  tenantId: string,
  user: Pick<User, 'userId'>,
  now: Date = new Date(),
): Promise<number> {
  const roles = await ddb.query<RoleAssignment>(client, tenantId, `USER#${user.userId}#ROLE#`, 'isActive = :isActive', { ':isActive': true });
  const schools = [...new Set(roles.items
    .filter((r) => r.schoolId && (!r.expiresAt || Date.parse(r.expiresAt) > now.getTime()))
    .map((r) => r.schoolId))];
  const context = { tenantId, userId: user.userId } as RequestContext;
  for (const schoolId of schools.length ? schools : [undefined]) {
    await ddb.putItem(client, peopleAuditRow(context, { action: 'USER_JOINED', ...userAuditTarget(user.userId, schoolId), after: { status: 'active' } }));
  }
  return Math.max(schools.length, 1);
}

export const PRESENCE_MIN_INTERVAL_MS = 90_000;

/**
 * A presence heartbeat: `lastSeenAt` moves only when the stored value is
 * older than PRESENCE_MIN_INTERVAL_MS, so a busy tab costs one conditional
 * write per interval. A missing USER row writes nothing (no stub rows).
 */
export async function recordPresence(
  ddb: Pick<DynamoDBClientService, 'updateItem'>,
  client: DynamoDBDocumentClient,
  tenantId: string,
  userId: string,
  nowMs: number = Date.now(),
): Promise<{ lastSeenAt: string; recorded: boolean }> {
  const now = new Date(nowMs).toISOString();
  const cutoff = new Date(nowMs - PRESENCE_MIN_INTERVAL_MS).toISOString();
  try {
    await ddb.updateItem<User>(
      client, tenantId, EntityKeyBuilder.user(userId),
      'SET lastSeenAt = :now',
      { ':now': now, ':cutoff': cutoff },
      'attribute_exists(entityType) AND (attribute_not_exists(lastSeenAt) OR lastSeenAt < :cutoff)',
    );
    return { lastSeenAt: now, recorded: true };
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return { lastSeenAt: now, recorded: false };
    throw err;
  }
}

/** The caller's own switch: a hidden user is invisible to colleagues, still visible to leaders and admins. */
export async function setPresenceHidden(
  ddb: Pick<DynamoDBClientService, 'updateItem'>,
  client: DynamoDBDocumentClient,
  tenantId: string,
  userId: string,
  hidden: boolean,
): Promise<void> {
  try {
    await ddb.updateItem<User>(
      client, tenantId, EntityKeyBuilder.user(userId),
      'SET presenceHidden = :hidden', { ':hidden': hidden }, 'attribute_exists(entityType)',
    );
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return;
    throw err;
  }
}
