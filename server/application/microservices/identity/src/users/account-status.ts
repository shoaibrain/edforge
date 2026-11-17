import type { AccountStatus } from '@aibrains/shared-types';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import type { User } from '../common/entities/user.entity';
import type { DynamoDBClientService } from '../common/services/dynamodb-client.service';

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
  opts: { ipAddress?: string; now?: string } = {},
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
  try {
    return await ddb.updateItem<User>(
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
}
