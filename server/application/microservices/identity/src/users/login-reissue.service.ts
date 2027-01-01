import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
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
import type { ChangeLoginEmailDto, LoginEmailChangeRefusal, LoginEmailChangeResultDto } from '@aibrains/shared-types';
import { deliverInvite } from './invite-delivery';
import { assertContactable } from './contact-allowed';
import { AcademicsContactMarksReaderService } from '../common/services/academics-contact-marks-reader.service';
import { newOutboxItem, normaliseEmail, recordCoreMetric, type OutboxItem } from '@app/common-utils';
import { maskEmail } from '@app/logger';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityOutbox } from '../common/services/identity-outbox';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import { StaffKeyBuilder, type Staff } from '../common/entities/staff.entity';
import type { User } from '../common/entities/user.entity';
import { emailInUse } from '../common/errors/email-in-use';
import { assertDeliverableEmail } from '../common/errors/email-not-deliverable';
import { peopleAuditRow, userAuditSnapshot, userAuditTarget } from '../common/services/people-audit.service';
import { assertAssignable } from '../staff/staff-assignment.service';
import { invitationDto, invitationRow } from './invitations';
import { photoSnapshotCondition } from '../profile-photos/photo-link-policy';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];
type Row = Record<string, unknown> & { tenantId: string; entityKey: string; entityType?: string };

/** The identity outbox kind that retires the old Cognito user and sends the new login's invitation. */
export const LOGIN_REISSUE_FOLLOW_UP = 'LOGIN_REISSUE_FOLLOW_UP';
/** The identity outbox kind that moves rows written through the old user id after the change. */
export const LOGIN_REISSUE_STRAGGLERS = 'LOGIN_REISSUE_STRAGGLERS';

export interface LoginReissueFollowUpPayload extends Record<string, unknown> {
  oldUsername: string;
  oldSub: string;
  newUsername: string;
  newSub: string;
}

export interface LoginReissueStragglersPayload extends Record<string, unknown> {
  oldUserId: string;
  newUserId: string;
}

/** The rows under `USER#{userId}` a never-used login can have; each moves to the new user id. */
const MOVABLE = new Set(['USER', 'USER_PREFERENCES', 'ROLE_ASSIGNMENT', 'USER_INVITATION']);
const PORTAL_ROLES = new Set(['Parent', 'Student']);
const DISABLED_STATUSES = new Set(['inactive', 'suspended', 'locked']);
/** The identity function times out after 29 s, so a started lock older than this belongs to a request that died. */
const STALE_LOCK_MS = 2 * 60_000;
/** How long a finished change answers a retry whose response was lost. */
const COMMITTED_LOCK_TTL_S = 30 * 86_400;
/** When to look for rows a concurrent writer put under the old user id after the change. */
const STRAGGLER_DELAY_MS = 10 * 60_000;
const MAX_TRANSACT_ITEMS = 100;
const FORCE_CHANGE_PASSWORD = 'FORCE_CHANGE_PASSWORD';

/** A Cognito user an earlier attempt may have created and not removed. */
interface Orphan {
  email: string;
  sub?: string;
  after: string;
}

interface ReissueLock extends Row {
  entityType: 'LOGIN_REISSUE';
  userId: string;
  staffId: string;
  newEmail: string;
  oldUsername: string;
  status: 'started' | 'abandoned' | 'committed';
  token: string;
  startedAt: string;
  newSub?: string;
  /** Set before the old Cognito user is disabled: if it is disabled, this change (or an earlier attempt) did it. */
  oldDisabled?: boolean;
  orphan?: Orphan;
  newUserId?: string;
  result?: LoginEmailChangeResultDto;
}

interface CognitoAccount {
  sub?: string;
  tenantId?: string;
  status?: string;
  enabled?: boolean;
  createdAt?: Date;
  attr: (name: string) => string | undefined;
}

/**
 * Moves a staff login that has never been used to a new sign-in email.
 *
 * The Cognito username is the email and can never change, and the user id is
 * the Cognito `sub`, so a new email means a new Cognito user and a new user
 * id. That is only safe for a login nobody has signed in with: no tokens, no
 * sessions, no login history and no actor references exist yet, and academics
 * links staff by staffId.
 *
 * One change per login at a time, under a lock row with a random token. The
 * old Cognito user is disabled (and checked again: nobody signed in meanwhile),
 * a new one created, then one transaction moves everything under `USER#{old}`
 * to `USER#{new}`, relinks STAFF, records `USER_ALIAS#{old}` and commits the
 * lock with the result. After the commit the old Cognito user is deleted and
 * the invitation sent (outbox, retried), and ten minutes later any row a
 * concurrent writer put under the old id is moved too.
 *
 * Before the commit a failure removes the new Cognito user and re-enables the
 * old one, unless the person was disabled or their employment ended
 * meanwhile. What it cannot undo stays on the lock (`abandoned`), and the next
 * attempt cleans it up first.
 */
@Injectable()
export class LoginReissueService {
  private readonly logger = new Logger(LoginReissueService.name);
  private readonly cognito: CognitoIdentityProviderClient;
  private readonly userPoolId: string;
  private readonly contactMarks = new AcademicsContactMarksReaderService();

  constructor(private readonly ddb: DynamoDBClientService) {
    this.cognito = new CognitoIdentityProviderClient({ region: process.env.AWS_REGION });
    this.userPoolId = process.env.COGNITO_USER_POOL_ID ?? '';
  }

  /** `PATCH /staff/:staffId/account` with `action: 'change_email'`. */
  async changeStaffLoginEmail(staffId: string, dto: ChangeLoginEmailDto, context: RequestContext): Promise<LoginEmailChangeResultDto> {
    const email = normaliseEmail(dto.email);
    assertDeliverableEmail(email);
    const { tenantId } = context;
    const client = await this.ddb.getClient(tenantId, context.jwtToken);
    const staff = await this.ddb.getItem<Staff>(client, tenantId, StaffKeyBuilder.staff(staffId));
    if (!staff) throw new NotFoundException('Staff member not found');
    if (!staff.userId) {
      throw new ConflictException({ code: 'STAFF_HAS_NO_LOGIN', message: 'This staff member has no login; correct the email on their record instead' });
    }
    const user = await this.ddb.getItem<User>(client, tenantId, EntityKeyBuilder.user(staff.userId));
    if (!user) refuse('login_missing');
    if (normaliseEmail(user.email) === email && user.cognitoUsername === email) return this.earlierResult(client, tenantId, user);
    if (user.staffId && user.staffId !== staffId) refuse('other_staff');
    if (user.userId === context.userId) refuse('self');
    if (user.globalRole === 'TenantAdmin') refuse('admin_target');
    assertAssignable(staff);
    if (DISABLED_STATUSES.has(user.status)) refuse('disabled');
    if (user.status !== 'pending' || user.lastLoginAt) refuse('signed_in');
    await assertContactable(this.contactMarks, this.ddb, client, tenantId, {
      userId: user.userId, email, phone: user.phone, firstName: user.firstName, lastName: user.lastName,
    });
    const rows = await this.rowsOf(client, tenantId, user.userId);
    const formerIds = user.previousUserIds ?? [];
    if (rows.some((r) => !MOVABLE.has(r.entityType ?? '')) || transactionSize(rows.length, formerIds.length) > MAX_TRANSACT_ITEMS) refuse('other_records');
    if (rows.some((r) => r.entityType === 'ROLE_ASSIGNMENT' && roleNames(r).some((role) => PORTAL_ROLES.has(role)))) refuse('portal_link');

    const lock = await this.takeLock(client, context, user, staffId, email);
    const oldId = user.userId;
    let createdSub: string | undefined;
    let result: LoginEmailChangeResultDto;
    let followUp: OutboxItem;
    try {
      const old = await this.cognitoAccount(user.cognitoUsername);
      if (!old) refuse('login_missing');
      if (old.enabled === false && !lock.oldDisabled) refuse('disabled');
      if (old.status !== FORCE_CHANGE_PASSWORD) refuse('signed_in');
      if (lock.orphan) await this.removeOrphan(client, tenantId, lock);
      await this.assertEmailFree(client, tenantId, email, user);
      if (old.enabled !== false) {
        await this.updateLock(client, lock, { oldDisabled: true });
        await this.cognito.send(new AdminDisableUserCommand({ UserPoolId: this.userPoolId, Username: user.cognitoUsername }));
      }
      // A sign-in that finished before the disable has set a password by now.
      if ((await this.cognitoAccount(user.cognitoUsername))?.status !== FORCE_CHANGE_PASSWORD) refuse('signed_in');

      const newSub = await this.createLogin(user, old, email, tenantId);
      createdSub = newSub;
      await this.updateLock(client, lock, { newSub });
      await this.cognito.send(new AdminAddUserToGroupCommand({ UserPoolId: this.userPoolId, Username: email, GroupName: tenantId }));

      const now = new Date();
      const at = now.toISOString();
      const invitation = invitationRow(tenantId, newSub, 'email_changed', context.userId, at);
      followUp = newOutboxItem<LoginReissueFollowUpPayload>(tenantId, LOGIN_REISSUE_FOLLOW_UP, {
        oldUsername: user.cognitoUsername, oldSub: user.cognitoSub ?? oldId, newUsername: email, newSub,
      }, now);
      const due = new Date(now.getTime() + STRAGGLER_DELAY_MS).toISOString();
      const stragglers: OutboxItem = {
        ...newOutboxItem<LoginReissueStragglersPayload>(tenantId, LOGIN_REISSUE_STRAGGLERS, { oldUserId: oldId, newUserId: newSub }, now),
        nextAttemptAt: due,
        gsi15sk: due,
      };
      const moved: User = {
        ...user,
        entityKey: EntityKeyBuilder.user(newSub),
        userId: newSub,
        staffId,
        email,
        cognitoUsername: email,
        cognitoSub: newSub,
        gsi1pk: GSIKeyBuilder.emailLookup(email),
        previousUserIds: [...formerIds, oldId],
        lastInvitedAt: at,
        updatedAt: at,
        updatedBy: context.userId,
        version: (user.version ?? 0) + 1,
      };
      result = { userId: newSub, previousUserId: oldId, email, accountStatus: 'invited', invitation: invitationDto(invitation) };
      await this.ddb.transactWrite(client, this.reissueItems({ context, user, moved, staff, rows, invitation, followUp, stragglers, lock, result, reason: dto.reason }));
    } catch (err: unknown) {
      await this.undo(client, tenantId, user, staffId, email, createdSub, lock);
      if ((err as { name?: string }).name === 'TransactionCanceledException') {
        throw new ConflictException({ code: 'LOGIN_EMAIL_CHANGE_CONFLICT', message: 'The account changed while its login email was being changed; try again' });
      }
      throw err;
    }

    await new IdentityOutbox(this.ddb)
      .deliver(followUp, { [LOGIN_REISSUE_FOLLOW_UP]: (item) => this.followUp(item) })
      .catch((err: unknown) => this.logger.warn({ action: 'login_reissue.follow_up_deferred', error: (err as Error).name }));
    recordCoreMetric('LoginReissued', { service: 'identity' });
    this.logger.log({ action: 'login_reissue.committed', from: maskEmail(user.email), to: maskEmail(email) });
    return result;
  }

  /**
   * After the commit (inline, and from the outbox sweep until it succeeds):
   * the old Cognito user is deleted if it is still the one this change
   * retired, and the invitation goes to the new login while it is still
   * waiting for its first sign-in.
   */
  async followUp(item: OutboxItem): Promise<void> {
    const p = item.payload as Partial<LoginReissueFollowUpPayload>;
    if (!p?.oldUsername || !p.oldSub || !p.newUsername || !p.newSub) {
      this.logger.error({ action: 'login_reissue.follow_up_malformed', outboxKey: item.entityKey });
      return;
    }
    if ((await this.cognitoAccount(p.oldUsername))?.sub === p.oldSub) {
      try {
        await this.cognito.send(new AdminDeleteUserCommand({ UserPoolId: this.userPoolId, Username: p.oldUsername }));
      } catch (err: unknown) {
        if ((err as { name?: string }).name !== 'UserNotFoundException') throw err;
      }
    }
    const fresh = await this.cognitoAccount(p.newUsername);
    if (fresh?.sub !== p.newSub || fresh.status !== FORCE_CHANGE_PASSWORD) return;
    await deliverInvite({ ddb: this.ddb, cognito: this.cognito, userPoolId: this.userPoolId }, this.ddb.getSystemClient(), item.tenantId, {
      username: p.newUsername, template: 'login-reissue', ref: p.newSub,
    });
  }

  /**
   * Ten minutes after a change: a writer that read the old user id just
   * before the commit (role sync, an import) may have put rows under it. Each
   * such row moves to the new id; one that cannot be moved fails the item, so
   * the outbox retries it and dead-letters (and alarms) if it stays.
   */
  async moveStragglers(item: OutboxItem): Promise<void> {
    const p = item.payload as Partial<LoginReissueStragglersPayload>;
    if (!p?.oldUserId || !p.newUserId) {
      this.logger.error({ action: 'login_reissue.stragglers_malformed', outboxKey: item.entityKey });
      return;
    }
    const client = this.ddb.getSystemClient();
    const table = this.ddb.getTableName();
    let kept = 0;
    for (const row of await this.rowsOf(client, item.tenantId, p.oldUserId)) {
      if (row.entityType !== 'USER' && MOVABLE.has(row.entityType ?? '')) {
        try {
          await this.ddb.transactWrite(client, [
            { Put: { TableName: table, Item: moveRow(row, p.oldUserId, p.newUserId), ConditionExpression: 'attribute_not_exists(entityKey)' } },
            { Delete: { TableName: table, Key: { tenantId: row.tenantId, entityKey: row.entityKey }, ...unchanged(row) } },
          ]);
          recordCoreMetric('LoginReissueStragglerMoved', { service: 'identity' });
          continue;
        } catch (err: unknown) {
          if ((err as { name?: string }).name !== 'TransactionCanceledException') throw err;
        }
      }
      kept++;
      this.logger.error({ action: 'login_reissue.straggler_kept', entityType: row.entityType });
    }
    if (kept > 0) throw new Error(`${kept} row(s) still under the old user id`);
  }

  /** A retry of a change that already went through gets its result again; otherwise the email simply is the login's. */
  private async earlierResult(client: DynamoDBDocumentClient, tenantId: string, user: User): Promise<LoginEmailChangeResultDto> {
    const formerIds = user.previousUserIds ?? [];
    const formerId = formerIds[formerIds.length - 1];
    const lock = formerId ? await this.ddb.getItem<ReissueLock>(client, tenantId, lockKey(formerId)) : null;
    if (lock?.status === 'committed' && lock.newUserId === user.userId && lock.result) return lock.result;
    throw new BadRequestException({ code: 'EMAIL_UNCHANGED', message: 'This is already the login email' });
  }

  private reissueItems(args: {
    context: RequestContext;
    user: User;
    moved: User;
    staff: Staff;
    rows: Row[];
    invitation: ReturnType<typeof invitationRow>;
    followUp: OutboxItem;
    stragglers: OutboxItem;
    lock: ReissueLock;
    result: LoginEmailChangeResultDto;
    reason: string;
  }): TransactItem[] {
    const { context, user, moved, staff, rows, invitation, followUp, stragglers, lock, result, reason } = args;
    const table = this.ddb.getTableName();
    const oldId = user.userId;
    const newId = moved.userId;
    const at = moved.updatedAt;
    const userUnchanged = unchanged(user as unknown as Row);
    const userPhotoUnchanged = photoSnapshotCondition(user, 'reissue');
    const staffUnchanged = unchanged(staff as unknown as Row);
    const items: TransactItem[] = [
      { Put: { TableName: table, Item: moved, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      {
        Delete: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: user.entityKey },
          ConditionExpression: `cognitoUsername = :username AND #status = :pending AND attribute_not_exists(lastLoginAt) AND ${userUnchanged.ConditionExpression} AND ${userPhotoUnchanged.ConditionExpression}`,
          ExpressionAttributeNames: { '#status': 'status', ...userUnchanged.ExpressionAttributeNames, ...userPhotoUnchanged.ExpressionAttributeNames },
          ExpressionAttributeValues: { ':username': user.cognitoUsername, ':pending': 'pending', ...userUnchanged.ExpressionAttributeValues, ...userPhotoUnchanged.ExpressionAttributeValues },
        },
      },
    ];
    for (const row of rows.filter((r) => r.entityType !== 'USER')) {
      items.push(
        { Put: { TableName: table, Item: moveRow(row, oldId, newId), ConditionExpression: 'attribute_not_exists(entityKey)' } },
        { Delete: { TableName: table, Key: { tenantId: row.tenantId, entityKey: row.entityKey }, ...unchanged(row) } },
      );
    }
    items.push(
      {
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: StaffKeyBuilder.staff(moved.staffId as string) },
          UpdateExpression: 'SET userId = :newId, email = :email, gsi2pk = :gsi2pk, updatedAt = :at, updatedBy = :by, #version = if_not_exists(#version, :zero) + :one',
          ConditionExpression: `userId = :oldId AND ${staffUnchanged.ConditionExpression}`,
          ExpressionAttributeNames: { '#version': 'version', ...staffUnchanged.ExpressionAttributeNames },
          ExpressionAttributeValues: {
            ':newId': newId, ':oldId': oldId, ':email': moved.email, ':gsi2pk': StaffKeyBuilder.emailLookup(moved.email), ':at': at, ':by': context.userId,
            ':zero': 0, ':one': 1, ...staffUnchanged.ExpressionAttributeValues,
          },
        },
      },
      { Put: { TableName: table, Item: invitation, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      { Put: { TableName: table, Item: followUp, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      { Put: { TableName: table, Item: stragglers, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      {
        Put: {
          TableName: table,
          Item: peopleAuditRow(context, {
            action: 'LOGIN_REISSUED',
            ...userAuditTarget(newId),
            before: { ...userAuditSnapshot(user), userId: oldId },
            after: { ...userAuditSnapshot(moved), userId: newId, emailChanged: true },
            reason,
          }),
        },
      },
      // Every id this person had now resolves to the current one: the timeline, the sign-in guard and the Stage 2 backfill read these.
      ...[...(user.previousUserIds ?? []), oldId].map((formerId): TransactItem => ({
        Put: { TableName: table, Item: aliasRow(context.tenantId, formerId, newId, at) },
      })),
      {
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: lock.entityKey },
          UpdateExpression: 'SET #status = :committed, newUserId = :newId, committedAt = :at, #result = :result, #ttl = :ttl',
          ConditionExpression: '#status = :started AND #token = :token',
          ExpressionAttributeNames: { '#status': 'status', '#result': 'result', '#ttl': 'ttl', '#token': 'token' },
          ExpressionAttributeValues: {
            ':committed': 'committed', ':started': 'started', ':token': lock.token, ':newId': newId, ':at': at, ':result': result,
            ':ttl': Math.floor(Date.parse(at) / 1000) + COMMITTED_LOCK_TTL_S,
          },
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
   * One change per login at a time: a started lock is refused until it is
   * stale, whatever email it is for. Taking over an abandoned or stale lock
   * carries what its attempt may have left: a disabled old user, and a new
   * Cognito user to remove.
   */
  private async takeLock(client: DynamoDBDocumentClient, context: RequestContext, user: User, staffId: string, newEmail: string): Promise<ReissueLock> {
    const entityKey = lockKey(user.userId);
    const existing = await this.ddb.getItem<ReissueLock>(client, context.tenantId, entityKey);
    if (existing?.status === 'started' && Date.parse(existing.startedAt) + STALE_LOCK_MS > Date.now()) throw inProgress();
    const earlier = existing && existing.status !== 'committed' ? existing : undefined;
    const lock: ReissueLock = {
      tenantId: context.tenantId,
      entityKey,
      entityType: 'LOGIN_REISSUE',
      userId: user.userId,
      staffId,
      newEmail,
      oldUsername: user.cognitoUsername,
      status: 'started',
      token: randomUUID(),
      startedAt: new Date().toISOString(),
      ...(earlier?.oldDisabled && { oldDisabled: true }),
      ...(earlier && { orphan: earlier.orphan ?? { email: earlier.newEmail, after: earlier.startedAt, ...(earlier.newSub && { sub: earlier.newSub }) } }),
    };
    const put = existing
      ? { TableName: this.ddb.getTableName(), Item: lock, ConditionExpression: '#token = :seen', ExpressionAttributeNames: { '#token': 'token' }, ExpressionAttributeValues: { ':seen': existing.token } }
      : { TableName: this.ddb.getTableName(), Item: lock, ConditionExpression: 'attribute_not_exists(entityKey)' };
    try {
      await this.ddb.transactWrite(client, [{ Put: put }]);
    } catch (err: unknown) {
      if ((err as { name?: string }).name !== 'TransactionCanceledException') throw err;
      throw inProgress();
    }
    return lock;
  }

  /** Changes the lock this request holds; fails if another request has taken it. */
  private async updateLock(client: DynamoDBDocumentClient, lock: ReissueLock, set: Partial<ReissueLock>, remove: Array<'orphan'> = []): Promise<void> {
    const names: Record<string, string> = { '#status': 'status', '#token': 'token' };
    const values: Record<string, unknown> = { ':started': 'started', ':token': lock.token };
    const sets = Object.entries(set).map(([field, value]) => {
      names[`#${field}`] = field;
      values[`:${field}`] = value;
      return `#${field} = :${field}`;
    });
    for (const field of remove) names[`#${field}`] = field;
    const expression = [
      sets.length > 0 ? `SET ${sets.join(', ')}` : '',
      remove.length > 0 ? `REMOVE ${remove.map((f) => `#${f}`).join(', ')}` : '',
    ].filter(Boolean).join(' ');
    await this.ddb.updateItem(client, lock.tenantId, lock.entityKey, expression, values, '#status = :started AND #token = :token', names);
    Object.assign(lock, set);
    for (const field of remove) delete lock[field];
  }

  /**
   * Removes the Cognito user an earlier attempt left, but only one that is
   * provably that attempt's: this tenant's, never signed in, made by that
   * attempt (its sub, or created after it started), and no user row has it.
   */
  private async removeOrphan(client: DynamoDBDocumentClient, tenantId: string, lock: ReissueLock): Promise<void> {
    const orphan = lock.orphan as Orphan;
    const holder = await this.cognitoAccount(orphan.email);
    const madeByThatAttempt = orphan.sub
      ? holder?.sub === orphan.sub
      : !!holder?.createdAt && holder.createdAt.getTime() >= Date.parse(orphan.after);
    if (holder?.sub && madeByThatAttempt && holder.tenantId === tenantId && holder.status === FORCE_CHANGE_PASSWORD
      && !(await this.ddb.getItem(client, tenantId, EntityKeyBuilder.user(holder.sub)))) {
      await this.cognito.send(new AdminDeleteUserCommand({ UserPoolId: this.userPoolId, Username: orphan.email }));
      this.logger.warn({ action: 'login_reissue.orphan_removed' });
    }
    await this.updateLock(client, lock, {}, ['orphan']);
  }

  /**
   * The new address is free: no USER or STAFF row of this tenant has it
   * (other than this person's own staff record), no Cognito username is it,
   * and no Cognito user of any tenant carries it as their email — the pool is
   * shared and Cognito does not keep emails unique.
   */
  private async assertEmailFree(client: DynamoDBDocumentClient, tenantId: string, email: string, user: User): Promise<void> {
    const users = await this.ddb.queryGSI<User>(client, 'GSI1', GSIKeyBuilder.emailLookup(email), `TENANT#${tenantId}`, 'eq');
    const staff = await this.ddb.queryGSI<Row>(client, 'GSI2', StaffKeyBuilder.emailLookup(email), undefined, 'eq', 'tenantId = :tenantId', { ':tenantId': tenantId });
    if (users.items.length > 0 || staff.items.some((s) => s.userId !== user.userId)) throw emailInUse();
    if (await this.cognitoAccount(email)) throw emailInUse();
    const listed = await this.cognito.send(new ListUsersCommand({ UserPoolId: this.userPoolId, Filter: `email = "${email.replace(/["\\]/g, '')}"`, Limit: 2 }));
    if ((listed.Users ?? []).some((u) => u.Username !== user.cognitoUsername)) throw emailInUse();
  }

  /** The new Cognito user's sub, made with the old one's names, tenant, role and tier. An existing username is never taken over. */
  private async createLogin(user: User, old: CognitoAccount, email: string, tenantId: string): Promise<string> {
    try {
      const created = await this.cognito.send(new AdminCreateUserCommand({
        UserPoolId: this.userPoolId,
        Username: email,
        MessageAction: 'SUPPRESS',
        UserAttributes: [
          { Name: 'email', Value: email },
          { Name: 'email_verified', Value: 'true' },
          { Name: 'given_name', Value: old.attr('given_name') ?? user.firstName },
          { Name: 'family_name', Value: old.attr('family_name') ?? user.lastName },
          { Name: 'custom:tenantId', Value: tenantId },
          { Name: 'custom:userRole', Value: old.attr('custom:userRole') ?? user.globalRole },
          { Name: 'custom:tenantTier', Value: old.attr('custom:tenantTier') ?? 'basic' },
          ...(old.attr('custom:tenantName') ? [{ Name: 'custom:tenantName', Value: old.attr('custom:tenantName')! }] : []),
        ],
      }));
      const sub = created.User?.Attributes?.find((a) => a.Name === 'sub')?.Value;
      if (!sub) throw new Error('Cognito returned no sub for the new login');
      return sub;
    } catch (err: unknown) {
      if ((err as { name?: string }).name === 'UsernameExistsException') throw emailInUse();
      throw err;
    }
  }

  /**
   * Before the commit: the new Cognito user is removed, and the old one is
   * enabled again unless the person was disabled or their employment ended
   * meanwhile. The lock is released when nothing is left over; otherwise it
   * is marked abandoned, so the next attempt removes what is left first.
   */
  private async undo(
    client: DynamoDBDocumentClient,
    tenantId: string,
    user: User,
    staffId: string,
    email: string,
    createdSub: string | undefined,
    lock: ReissueLock,
  ): Promise<void> {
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
    const newGone = !createdSub || await attempt('delete_new', async () => {
      if ((await this.cognitoAccount(email))?.sub === createdSub) {
        await this.cognito.send(new AdminDeleteUserCommand({ UserPoolId: this.userPoolId, Username: email }));
      }
    });
    let oldSettled = !lock.oldDisabled;
    if (lock.oldDisabled) {
      let stillWanted: boolean | undefined;
      await attempt('check_old', async () => { stillWanted = await this.stillWanted(client, tenantId, user.userId, staffId); });
      if (stillWanted === false) oldSettled = true;
      else if (stillWanted) {
        oldSettled = await attempt('enable_old', () => this.cognito.send(new AdminEnableUserCommand({ UserPoolId: this.userPoolId, Username: user.cognitoUsername })));
      }
    }
    if (newGone && oldSettled && !lock.orphan) {
      await attempt('release_lock', () => this.ddb.transactWrite(client, [{
        Delete: {
          TableName: this.ddb.getTableName(),
          Key: { tenantId, entityKey: lock.entityKey },
          ConditionExpression: '#token = :token',
          ExpressionAttributeNames: { '#token': 'token' },
          ExpressionAttributeValues: { ':token': lock.token },
        },
      }]));
    } else {
      await attempt('abandon_lock', () => this.updateLock(client, lock, { status: 'abandoned' }));
    }
  }

  /** The person should still have their login: the user row is not disabled and their employment has not ended. */
  private async stillWanted(client: DynamoDBDocumentClient, tenantId: string, userId: string, staffId: string): Promise<boolean> {
    const [user, staff] = await Promise.all([
      this.ddb.getItem<User>(client, tenantId, EntityKeyBuilder.user(userId)),
      this.ddb.getItem<Staff>(client, tenantId, StaffKeyBuilder.staff(staffId)),
    ]);
    if (!user || DISABLED_STATUSES.has(user.status) || !staff) return false;
    try {
      assertAssignable(staff);
      return true;
    } catch {
      return false;
    }
  }

  private async cognitoAccount(username: string): Promise<CognitoAccount | undefined> {
    try {
      const out = await this.cognito.send(new AdminGetUserCommand({ UserPoolId: this.userPoolId, Username: username }));
      const attr = (name: string) => out.UserAttributes?.find((a) => a.Name === name)?.Value;
      return { sub: attr('sub'), tenantId: attr('custom:tenantId'), status: out.UserStatus, enabled: out.Enabled, createdAt: out.UserCreateDate, attr };
    } catch (err: unknown) {
      if ((err as { name?: string }).name === 'UserNotFoundException') return undefined;
      throw err;
    }
  }
}

function refuse(reason: LoginEmailChangeRefusal): never {
  throw new ConflictException({
    code: 'LOGIN_EMAIL_CHANGE_NOT_AVAILABLE',
    reason,
    message: REFUSALS[reason],
  });
}

function inProgress(): ConflictException {
  return new ConflictException({ code: 'LOGIN_EMAIL_CHANGE_IN_PROGRESS', message: 'A change of this login email is in progress; try again in a few minutes' });
}

const REFUSALS: Record<LoginEmailChangeRefusal, string> = {
  self: 'Another TenantAdmin must change your own login email',
  admin_target: 'A TenantAdmin\'s login email cannot be changed here yet',
  signed_in: 'This login has already been used; its email cannot be changed here yet',
  disabled: 'Re-enable the account before changing its login email',
  portal_link: 'A parent or student portal login\'s email cannot be changed here yet',
  other_records: 'This login has records that cannot be moved; its email cannot be changed here',
  other_staff: 'This login belongs to another staff member',
  login_missing: 'This staff member\'s login no longer exists; give them a login again',
};

const lockKey = (userId: string): string => `LOGIN_REISSUE#${userId}`;

/** One change's transaction: two items per moved row, then STAFF, invitation, two outbox items, audit, alias and lock, and one alias per earlier id. */
function transactionSize(movedRows: number, formerIds: number): number {
  return movedRows * 2 + 7 + formerIds;
}

function aliasRow(tenantId: string, formerId: string, userId: string, at: string): Row {
  return { tenantId, entityKey: `USER_ALIAS#${formerId}`, entityType: 'USER_ALIAS', aliasOf: formerId, userId, updatedAt: at };
}

/** A condition that the row is as it was read: its version, else its updatedAt, else that it still exists. */
function unchanged(row: Row): { ConditionExpression: string; ExpressionAttributeNames?: Record<string, string>; ExpressionAttributeValues?: Record<string, unknown> } {
  if (typeof row.version === 'number') {
    return { ConditionExpression: '#version = :seenVersion', ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':seenVersion': row.version } };
  }
  if (typeof row.updatedAt === 'string') {
    return { ConditionExpression: 'updatedAt = :seenUpdatedAt', ExpressionAttributeValues: { ':seenUpdatedAt': row.updatedAt } };
  }
  return { ConditionExpression: 'attribute_exists(entityKey)' };
}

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
