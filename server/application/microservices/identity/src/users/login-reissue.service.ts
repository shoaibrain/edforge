import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminDisableUserCommand,
  AdminEnableUserCommand,
  AdminGetUserCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import type { ChangeLoginEmailDto, LoginEmailChangeResultDto } from '@aibrains/shared-types';
import { newOutboxItem, normaliseEmail, recordCoreMetric, type OutboxItem } from '@app/common-utils';
import { maskEmail } from '@app/logger';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityOutbox } from '../common/services/identity-outbox';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import { StaffKeyBuilder } from '../common/entities/staff.entity';
import type { User } from '../common/entities/user.entity';
import { emailInUse } from '../common/errors/email-in-use';
import { assertDeliverableEmail } from '../common/errors/email-not-deliverable';
import { peopleAuditRow, userAuditSnapshot, userAuditTarget } from '../common/services/people-audit.service';
import { invitationDto, invitationRow } from './invitations';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];
type Row = Record<string, unknown> & { tenantId: string; entityKey: string; entityType?: string };

/** The identity outbox kind that retires the old Cognito user and sends the new login's invitation. */
export const LOGIN_REISSUE_FOLLOW_UP = 'LOGIN_REISSUE_FOLLOW_UP';

export interface LoginReissueFollowUpPayload extends Record<string, unknown> {
  userId: string;
  oldUsername: string;
  newUsername: string;
}

export type LoginEmailRefusal = 'self' | 'admin_target' | 'signed_in' | 'disabled' | 'portal_link' | 'other_records';

/** The rows under `USER#{userId}` a never-used login can have; each moves to the new user id. */
const MOVABLE = new Set(['USER', 'USER_PREFERENCES', 'ROLE_ASSIGNMENT', 'USER_INVITATION']);
const PORTAL_ROLES = new Set(['Parent', 'Student']);
const DISABLED_STATUSES = new Set(['inactive', 'suspended', 'locked']);
/** A lock older than this belongs to a request that died; the next one may take it over. */
const STALE_LOCK_MS = 15 * 60_000;
/** DynamoDB's transaction limit, less the USER put/delete, STAFF, invitation, outbox, audit and lock items. */
const MAX_MOVED_ROWS = Math.floor((100 - 7) / 2);

interface ReissueLock extends Row {
  entityType: 'LOGIN_REISSUE';
  userId: string;
  newEmail: string;
  oldUsername: string;
  status: 'started' | 'committed';
  startedAt: string;
  startedBy: string;
  newSub?: string;
  newUserId?: string;
}

/**
 * Moves a login that has never been used to a new sign-in email.
 *
 * The Cognito username is the email and can never change, and the user id is
 * the Cognito `sub`, so a new email means a new Cognito user and a new user
 * id. That is only safe for a login nobody has signed in with: no tokens, no
 * sessions, no login history and no actor references exist yet, and academics
 * links staff by staffId. Everything under `USER#{old}` moves to `USER#{new}`
 * in one transaction with the STAFF link; the old Cognito user is disabled
 * first and deleted after the commit, then the invitation goes to the new
 * address. A failure before the commit removes the new Cognito user and
 * re-enables the old one.
 *
 * Refused (409 LOGIN_EMAIL_CHANGE_NOT_AVAILABLE) for the caller's own login,
 * a TenantAdmin, a login that has been used or is disabled, a parent or
 * student portal login, and any login with rows it does not know how to move.
 */
@Injectable()
export class LoginReissueService {
  private readonly logger = new Logger(LoginReissueService.name);
  private readonly cognito: CognitoIdentityProviderClient;
  private readonly userPoolId: string;

  constructor(private readonly ddb: DynamoDBClientService) {
    this.cognito = new CognitoIdentityProviderClient({ region: process.env.AWS_REGION });
    this.userPoolId = process.env.COGNITO_USER_POOL_ID ?? '';
  }

  /**
   * `PATCH /staff/:staffId/account` — the staff member's login moves to a new
   * email. A staff member without a login has no login email: their contact
   * email is corrected on the staff record instead (409 STAFF_HAS_NO_LOGIN).
   */
  async changeStaffLoginEmail(staffId: string, dto: ChangeLoginEmailDto, context: RequestContext): Promise<LoginEmailChangeResultDto> {
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const staff = await this.ddb.getItem<{ userId?: string }>(client, context.tenantId, StaffKeyBuilder.staff(staffId));
    if (!staff) throw new NotFoundException('Staff member not found');
    if (!staff.userId) {
      throw new ConflictException({ code: 'STAFF_HAS_NO_LOGIN', message: 'This staff member has no login; correct the email on their record instead' });
    }
    return this.changeLoginEmail(staff.userId, dto, context);
  }

  async changeLoginEmail(userId: string, dto: ChangeLoginEmailDto, context: RequestContext): Promise<LoginEmailChangeResultDto> {
    const email = normaliseEmail(dto.email);
    assertDeliverableEmail(email);
    const client = await this.ddb.getClient(context.tenantId, context.jwtToken);
    const user = await this.ddb.getItem<User>(client, context.tenantId, EntityKeyBuilder.user(userId));
    if (!user) throw new NotFoundException('User not found');
    if (normaliseEmail(user.email) === email && user.cognitoUsername === email) {
      throw new BadRequestException({ code: 'EMAIL_UNCHANGED', message: 'This is already the login email' });
    }
    if (userId === context.userId) refuse('self');
    if (user.globalRole === 'TenantAdmin') refuse('admin_target');
    if (DISABLED_STATUSES.has(user.status)) refuse('disabled');
    if (user.status !== 'pending' || user.lastLoginAt || (await this.cognitoStatus(user.cognitoUsername)) !== 'FORCE_CHANGE_PASSWORD') {
      refuse('signed_in');
    }
    const rows = await this.rowsOf(client, context.tenantId, userId);
    if (rows.some((r) => !MOVABLE.has(r.entityType ?? '')) || rows.length > MAX_MOVED_ROWS) refuse('other_records');
    if (rows.some((r) => r.entityType === 'ROLE_ASSIGNMENT' && roleNames(r).some((role) => PORTAL_ROLES.has(role)))) refuse('portal_link');

    const lock = await this.takeLock(client, context, user, email);
    await this.assertEmailFree(client, context.tenantId, email, lock);

    let createdSub: string | undefined;
    let committed = false;
    try {
      await this.cognito.send(new AdminDisableUserCommand({ UserPoolId: this.userPoolId, Username: user.cognitoUsername }));
      const newSub = await this.createLogin(user, email, context.tenantId, lock);
      createdSub = newSub;
      await this.ddb.updateItem(client, context.tenantId, lock.entityKey, 'SET newSub = :sub', { ':sub': newSub });
      await this.cognito.send(new AdminAddUserToGroupCommand({ UserPoolId: this.userPoolId, Username: email, GroupName: context.tenantId }));

      const now = new Date().toISOString();
      const invitation = invitationRow(context.tenantId, newSub, 'reissued', context.userId, now);
      const followUp = newOutboxItem<LoginReissueFollowUpPayload>(
        context.tenantId, LOGIN_REISSUE_FOLLOW_UP, { userId: newSub, oldUsername: user.cognitoUsername, newUsername: email },
      );
      const moved: User = {
        ...user,
        entityKey: EntityKeyBuilder.user(newSub),
        userId: newSub,
        email,
        cognitoUsername: email,
        cognitoSub: newSub,
        gsi1pk: GSIKeyBuilder.emailLookup(email),
        previousUserIds: [...(user.previousUserIds ?? []), userId],
        lastInvitedAt: now,
        updatedAt: now,
        updatedBy: context.userId,
        version: (user.version ?? 0) + 1,
      };
      await this.ddb.transactWrite(client, this.reissueItems(context, user, moved, rows, invitation, followUp, lock, dto.reason));
      committed = true;

      await new IdentityOutbox(this.ddb)
        .deliver(followUp, { [LOGIN_REISSUE_FOLLOW_UP]: (item) => this.followUp(item) })
        .catch((err: unknown) => this.logger.warn({ action: 'login_reissue.follow_up_deferred', error: (err as Error).name }));

      recordCoreMetric('LoginReissued', { service: 'identity' });
      this.logger.log({ action: 'login_reissue.committed', from: maskEmail(user.email), to: maskEmail(email) });
      return { userId: newSub, previousUserId: userId, email, accountStatus: 'invited', invitation: invitationDto(invitation) };
    } catch (err: unknown) {
      if (!committed) await this.undo(client, context.tenantId, user, email, createdSub, lock);
      if ((err as { name?: string }).name === 'TransactionCanceledException') {
        throw new ConflictException({ code: 'LOGIN_EMAIL_CHANGE_CONFLICT', message: 'The account changed while its login email was being changed; try again' });
      }
      throw err;
    }
  }

  /**
   * After the commit (inline, and again from the outbox sweep until it
   * succeeds): the old Cognito user is deleted (already gone is done) and the
   * new login's invitation is sent.
   */
  async followUp(item: OutboxItem): Promise<void> {
    const p = item.payload as Partial<LoginReissueFollowUpPayload>;
    if (!p?.oldUsername || !p.newUsername) {
      this.logger.error({ action: 'login_reissue.follow_up_malformed', outboxKey: item.entityKey });
      return;
    }
    try {
      await this.cognito.send(new AdminDeleteUserCommand({ UserPoolId: this.userPoolId, Username: p.oldUsername }));
    } catch (err: unknown) {
      if ((err as { name?: string }).name !== 'UserNotFoundException') throw err;
    }
    await this.cognito.send(new AdminCreateUserCommand({
      UserPoolId: this.userPoolId,
      Username: p.newUsername,
      MessageAction: 'RESEND',
      DesiredDeliveryMediums: ['EMAIL'],
    }));
  }

  private reissueItems(
    context: RequestContext,
    user: User,
    moved: User,
    rows: Row[],
    invitation: ReturnType<typeof invitationRow>,
    followUp: OutboxItem,
    lock: ReissueLock,
    reason: string,
  ): TransactItem[] {
    const table = this.ddb.getTableName();
    const oldId = user.userId;
    const newId = moved.userId;
    const items: TransactItem[] = [
      { Put: { TableName: table, Item: moved, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      {
        Delete: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: user.entityKey },
          ConditionExpression: 'cognitoUsername = :username AND #status = :pending AND attribute_not_exists(lastLoginAt)',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':username': user.cognitoUsername, ':pending': 'pending' },
        },
      },
    ];
    for (const row of rows.filter((r) => r.entityType !== 'USER')) {
      items.push(
        { Put: { TableName: table, Item: moveRow(row, oldId, newId), ConditionExpression: 'attribute_not_exists(entityKey)' } },
        { Delete: { TableName: table, Key: { tenantId: row.tenantId, entityKey: row.entityKey } } },
      );
    }
    if (user.staffId) {
      items.push({
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: StaffKeyBuilder.staff(user.staffId) },
          UpdateExpression: 'SET userId = :newId, email = :email, gsi2pk = :gsi2pk, updatedAt = :at, updatedBy = :by',
          ConditionExpression: 'userId = :oldId',
          ExpressionAttributeValues: {
            ':newId': newId, ':oldId': oldId, ':email': moved.email, ':gsi2pk': StaffKeyBuilder.emailLookup(moved.email), ':at': moved.updatedAt, ':by': context.userId,
          },
        },
      });
    }
    items.push(
      { Put: { TableName: table, Item: invitation, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      { Put: { TableName: table, Item: followUp, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      {
        Put: {
          TableName: table,
          Item: peopleAuditRow(context, {
            action: 'LOGIN_REISSUED',
            ...userAuditTarget(newId),
            before: { ...userAuditSnapshot(user), userId: oldId },
            after: { ...userAuditSnapshot(moved), userId: newId },
            reason,
          }),
        },
      },
      {
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: lock.entityKey },
          UpdateExpression: 'SET #status = :committed, newUserId = :newId, committedAt = :at',
          ConditionExpression: '#status = :started AND startedAt = :startedAt',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':committed': 'committed', ':started': 'started', ':startedAt': lock.startedAt, ':newId': newId, ':at': moved.updatedAt },
        },
      },
    );
    return items;
  }

  /** Every row under `USER#{userId}` (the USER row and its `#…` children), and nothing of another user. */
  private async rowsOf(client: DynamoDBDocumentClient, tenantId: string, userId: string): Promise<Row[]> {
    const own = EntityKeyBuilder.user(userId);
    const rows: Row[] = [];
    let cursor: Record<string, unknown> | undefined;
    do {
      const page = await this.ddb.query<Row>(client, tenantId, own, undefined, undefined, undefined, 500, cursor, undefined, true);
      rows.push(...page.items.filter((r) => r.entityKey === own || r.entityKey.startsWith(`${own}#`)));
      cursor = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString()) : undefined;
    } while (cursor);
    return rows;
  }

  /**
   * One change per user at a time. A request retried with the same email
   * resumes its own lock; a lock left by a request that died is taken over
   * after `STALE_LOCK_MS`.
   */
  private async takeLock(client: DynamoDBDocumentClient, context: RequestContext, user: User, newEmail: string): Promise<ReissueLock> {
    const entityKey = `LOGIN_REISSUE#${user.userId}`;
    const existing = await this.ddb.getItem<ReissueLock>(client, context.tenantId, entityKey);
    const stale = existing && Date.parse(existing.startedAt) + STALE_LOCK_MS < Date.now();
    if (existing?.status === 'started' && existing.newEmail !== newEmail && !stale) {
      throw new ConflictException({ code: 'LOGIN_EMAIL_CHANGE_IN_PROGRESS', message: 'Another change of this login email is in progress' });
    }
    const lock: ReissueLock = {
      tenantId: context.tenantId,
      entityKey,
      entityType: 'LOGIN_REISSUE',
      userId: user.userId,
      newEmail,
      oldUsername: user.cognitoUsername,
      status: 'started',
      startedAt: new Date().toISOString(),
      startedBy: context.userId,
      ...(existing?.status === 'started' && existing.newEmail === newEmail && existing.newSub && { newSub: existing.newSub }),
    };
    try {
      await this.ddb.transactWrite(client, [{
        Put: existing
          ? {
            TableName: this.ddb.getTableName(),
            Item: lock,
            ConditionExpression: 'startedAt = :seen',
            ExpressionAttributeValues: { ':seen': existing.startedAt },
          }
          : { TableName: this.ddb.getTableName(), Item: lock, ConditionExpression: 'attribute_not_exists(entityKey)' },
      }]);
    } catch (err: unknown) {
      if ((err as { name?: string }).name !== 'TransactionCanceledException') throw err;
      throw new ConflictException({ code: 'LOGIN_EMAIL_CHANGE_IN_PROGRESS', message: 'Another change of this login email is in progress' });
    }
    return lock;
  }

  /**
   * The new address is free: no USER or STAFF row of this tenant has it, no
   * Cognito username is it (other than this request's own new login, on a
   * retry), and no Cognito user of any tenant carries it as their email —
   * the pool is shared and Cognito does not keep emails unique.
   */
  private async assertEmailFree(client: DynamoDBDocumentClient, tenantId: string, email: string, lock: ReissueLock): Promise<void> {
    try {
      const users = await this.ddb.queryGSI<User>(client, 'GSI1', GSIKeyBuilder.emailLookup(email), `TENANT#${tenantId}`, 'eq');
      const staff = await this.ddb.queryGSI<Row>(client, 'GSI2', StaffKeyBuilder.emailLookup(email), undefined, 'eq', 'tenantId = :tenantId', { ':tenantId': tenantId });
      if (users.items.length > 0 || staff.items.some((s) => s.userId !== lock.userId)) throw emailInUse();
      const holder = await this.cognitoUser(email);
      if (holder && !(lock.newSub && holder.sub === lock.newSub)) throw emailInUse();
      const listed = await this.cognito.send(new ListUsersCommand({ UserPoolId: this.userPoolId, Filter: `email = "${email.replace(/["\\]/g, '')}"`, Limit: 2 }));
      const others = (listed.Users ?? []).filter((u) => u.Username !== email && u.Username !== lock.oldUsername);
      if (others.length > 0) throw emailInUse();
    } catch (err: unknown) {
      await this.ddb.deleteItem(client, tenantId, lock.entityKey).catch(() => undefined);
      throw err;
    }
  }

  /** The new Cognito user's sub, made with the old one's names, tenant, role and tier; on a retry, the one this request already made. */
  private async createLogin(user: User, email: string, tenantId: string, lock: ReissueLock): Promise<string> {
    const old = await this.cognito.send(new AdminGetUserCommand({ UserPoolId: this.userPoolId, Username: user.cognitoUsername }));
    const attr = (name: string) => old.UserAttributes?.find((a) => a.Name === name)?.Value;
    let sub: string | undefined;
    try {
      const created = await this.cognito.send(new AdminCreateUserCommand({
        UserPoolId: this.userPoolId,
        Username: email,
        MessageAction: 'SUPPRESS',
        UserAttributes: [
          { Name: 'email', Value: email },
          { Name: 'email_verified', Value: 'true' },
          { Name: 'given_name', Value: attr('given_name') ?? user.firstName },
          { Name: 'family_name', Value: attr('family_name') ?? user.lastName },
          { Name: 'custom:tenantId', Value: tenantId },
          { Name: 'custom:userRole', Value: attr('custom:userRole') ?? user.globalRole },
          { Name: 'custom:tenantTier', Value: attr('custom:tenantTier') ?? 'basic' },
        ],
      }));
      sub = created.User?.Attributes?.find((a) => a.Name === 'sub')?.Value;
    } catch (err: unknown) {
      if ((err as { name?: string }).name !== 'UsernameExistsException') throw err;
      const existing = await this.cognitoUser(email);
      if (!lock.newSub || existing?.sub !== lock.newSub || existing.tenantId !== tenantId) throw emailInUse();
      sub = existing.sub;
    }
    if (!sub) throw new Error('Cognito returned no sub for the new login');
    return sub;
  }

  /**
   * Before the commit: the new Cognito user (when this request made it) is
   * removed and the old one enabled again. The lock is released only once
   * the new user is gone; otherwise it keeps `newSub`, so a retry with the
   * same email resumes with that user instead of finding the email in use.
   */
  private async undo(client: DynamoDBDocumentClient, tenantId: string, user: User, email: string, createdSub: string | undefined, lock: ReissueLock): Promise<void> {
    const attempt = async (step: string, run: () => Promise<unknown>): Promise<boolean> => {
      try {
        await run();
        return true;
      } catch (err: unknown) {
        recordCoreMetric('LoginReissueUndoFailed', { service: 'identity', step });
        this.logger.error({ action: 'login_reissue.undo_failed', step, error: (err as Error).name });
        return false;
      }
    };
    const newGone = !createdSub || await attempt('delete_new', () => this.cognito.send(new AdminDeleteUserCommand({ UserPoolId: this.userPoolId, Username: email })));
    await attempt('enable_old', () => this.cognito.send(new AdminEnableUserCommand({ UserPoolId: this.userPoolId, Username: user.cognitoUsername })));
    if (newGone) await attempt('release_lock', () => this.ddb.deleteItem(client, tenantId, lock.entityKey));
  }

  private async cognitoStatus(username: string): Promise<string | undefined> {
    const out = await this.cognito.send(new AdminGetUserCommand({ UserPoolId: this.userPoolId, Username: username }));
    return out.UserStatus;
  }

  private async cognitoUser(username: string): Promise<{ sub?: string; tenantId?: string } | undefined> {
    try {
      const out = await this.cognito.send(new AdminGetUserCommand({ UserPoolId: this.userPoolId, Username: username }));
      const attr = (name: string) => out.UserAttributes?.find((a) => a.Name === name)?.Value;
      return { sub: attr('sub'), tenantId: attr('custom:tenantId') };
    } catch (err: unknown) {
      if ((err as { name?: string }).name === 'UserNotFoundException') return undefined;
      throw err;
    }
  }
}

function refuse(reason: LoginEmailRefusal): never {
  throw new ConflictException({
    code: 'LOGIN_EMAIL_CHANGE_NOT_AVAILABLE',
    reason,
    message: REFUSALS[reason],
  });
}

const REFUSALS: Record<LoginEmailRefusal, string> = {
  self: 'Another TenantAdmin must change your own login email',
  admin_target: 'A TenantAdmin\'s login email cannot be changed here yet',
  signed_in: 'This login has already been used; its email cannot be changed here yet',
  disabled: 'Re-enable the account before changing its login email',
  portal_link: 'A parent or student portal login\'s email cannot be changed here yet',
  other_records: 'This login has records that cannot be moved; its email cannot be changed here',
};

function roleNames(row: Row): string[] {
  const roles = Array.isArray(row.roles) ? (row.roles as unknown[]).map(String) : [];
  return typeof row.role === 'string' ? [...roles, row.role] : roles;
}

/** A row under `USER#{old}` as it is under `USER#{new}`: the key, its `userId` and any GSI key naming the user. */
export function moveRow(row: Row, oldId: string, newId: string): Row {
  const out: Row = { ...row };
  for (const [field, value] of Object.entries(row)) {
    if (typeof value === 'string' && (field === 'entityKey' || field === 'userId' || field.startsWith('gsi')) && value.includes(oldId)) {
      out[field] = value.split(oldId).join(newId);
    }
  }
  return out;
}
