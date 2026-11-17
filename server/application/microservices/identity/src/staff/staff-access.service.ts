import { Injectable, Logger, Optional } from '@nestjs/common';
import { AdminGetUserCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import type { StaffAccessStatus } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { User } from '../common/entities/user.entity';
import { accessStatusOf } from './staff-access-status';

const BATCH = 100;

/**
 * Cognito's `Enabled` per username, cached for a few minutes per function
 * instance. A user Cognito does not have cannot sign in (false); any other
 * failure is unknown and not cached, and the USER row decides.
 */
export class CognitoEnabledLookup {
  private readonly cache = new Map<string, { enabled: boolean; at: number }>();
  private readonly logger = new Logger(CognitoEnabledLookup.name);

  constructor(
    private client?: Pick<CognitoIdentityProviderClient, 'send'>,
    private readonly userPoolId: string | undefined = process.env.COGNITO_USER_POOL_ID,
    private readonly ttlMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  cached(username: string | undefined): boolean | undefined {
    const hit = username ? this.cache.get(username) : undefined;
    return hit && this.now() - hit.at < this.ttlMs ? hit.enabled : undefined;
  }

  async enabled(username: string | undefined): Promise<boolean | undefined> {
    if (!username || !this.userPoolId) return undefined;
    const hit = this.cached(username);
    if (hit !== undefined) return hit;
    this.client ??= new CognitoIdentityProviderClient({ region: process.env.AWS_REGION });
    try {
      const out = await this.client.send(new AdminGetUserCommand({ UserPoolId: this.userPoolId, Username: username }));
      return this.remember(username, out.Enabled !== false);
    } catch (err: unknown) {
      if ((err as { name?: string }).name === 'UserNotFoundException') return this.remember(username, false);
      this.logger.warn({ action: 'staff_access.cognito_unavailable', error: (err as { name?: string }).name });
      return undefined;
    }
  }

  private remember(username: string, enabled: boolean): boolean {
    this.cache.set(username, { enabled, at: this.now() });
    return enabled;
  }
}

/**
 * CORE-7.B04 (UX-02) — `accessStatus` on full staff records (a directory
 * projection gets none). The USER rows come in one batch read; Cognito is
 * asked on a single record's read and only consulted from the cache on lists.
 */
@Injectable()
export class StaffAccessService {
  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    @Optional() private readonly cognito: CognitoEnabledLookup = new CognitoEnabledLookup(),
  ) {}

  async withAccess<T extends { userId?: string; projection?: string }>(items: T[], context: RequestContext, opts: { cognito?: boolean } = {}): Promise<Array<T & { accessStatus?: StaffAccessStatus }>> {
    const full = items.filter((i) => i.projection !== 'directory');
    const users = await this.users(full.map((i) => i.userId).filter((id): id is string => !!id), context);
    return Promise.all(items.map(async (item) => {
      if (item.projection === 'directory') return item;
      const user = item.userId ? users.get(item.userId) : undefined;
      const enabled = user ? (opts.cognito ? await this.cognito.enabled(user.cognitoUsername) : this.cognito.cached(user.cognitoUsername)) : undefined;
      return { ...item, accessStatus: accessStatusOf(user, enabled) };
    }));
  }

  /** The USER rows by id, in batches; a key the batch did not return is read on its own. */
  async users(userIds: string[], context: RequestContext): Promise<Map<string, User>> {
    const ids = [...new Set(userIds)];
    const out = new Map<string, User>();
    if (!ids.length) return out;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    for (let i = 0; i < ids.length; i += BATCH) {
      const keys = ids.slice(i, i + BATCH).map((id) => ({ tenantId: context.tenantId, entityKey: EntityKeyBuilder.user(id) }));
      for (const u of await this.dynamoDBClient.batchGetItems<User>(client, keys)) out.set(u.userId, u);
    }
    for (const id of ids.filter((x) => !out.has(x))) {
      const u = await this.dynamoDBClient.getItem<User>(client, context.tenantId, EntityKeyBuilder.user(id));
      if (u) out.set(id, u);
    }
    return out;
  }
}
