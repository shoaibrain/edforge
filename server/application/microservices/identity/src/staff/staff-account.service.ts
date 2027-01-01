import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException, forwardRef } from '@nestjs/common';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import type { CreateStaffAccountDto, CreateStaffWithUserDto, StaffAccountResultDto, StaffResponseDto, StaffWithUserResponseDto } from '@aibrains/shared-types';
import type { RebindStaffLoginDto, RebindStaffLoginResultDto } from '../common/dto/zod-dtos';
import { maskEmail } from '@app/logger';
import { academicFlagOn, newOutboxItem, normaliseEmail } from '@app/common-utils';
import { emailInUse } from '../common/errors/email-in-use';
import { assertDeliverableEmail } from '../common/errors/email-not-deliverable';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { IdentityOutbox } from '../common/services/identity-outbox';
import { peopleAuditRow, userAuditTarget } from '../common/services/people-audit.service';
import { STAFF_LOGIN_UNLINKED, type StaffLoginUnlinkedPayload } from './staff-login-unlinked';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import { StaffKeyBuilder, type Staff, type StaffRole } from '../common/entities/staff.entity';
import type { User } from '../common/entities/user.entity';
import { RoleSyncService } from '../roles/role-sync.service';
import { RolesService } from '../roles/roles.service';
import { effectiveSchoolRoles } from '../common/entities/role-assignment.entity';
import { staffRoleToSchoolRole } from '../common/utils/role-mapper';
import { UsersService } from '../users/users.service';
import { StaffService } from './staff.service';
import { assertAssignable } from './staff-assignment.service';
import { accessStatusOf } from './staff-access-status';
import {
  photoSnapshotCondition,
  reconcilePhotoForLink,
  throwMappedDdbWriteError,
  versionCondition,
  withTransientRetry,
} from '../profile-photos/photo-link-policy';
import { emailIsStudentLogin, isStudentOnlyLogin } from '../common/services/student-login';

interface AssignmentRow {
  schoolId: string;
  role: string;
  assignmentStatus?: string;
}

/**
 * CORE-7.B01 (LC-07, DATA-07) — staff logins. The staff record is written
 * first, with every field the caller sent, then the user, then both links
 * (`STAFF.userId`, `USER.staffId`) in one conditional write, then the roles
 * of the staff member's active assignments. Each step is skipped when an
 * earlier attempt already did it, so a replay of the same request finishes
 * the job instead of failing.
 */
@Injectable()
export class StaffAccountService {
  private readonly logger = new Logger(StaffAccountService.name);

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly staffService: StaffService,
    @Inject(forwardRef(() => UsersService))
    private readonly usersService: UsersService,
    private readonly roleSync: RoleSyncService,
    private readonly rolesService: RolesService,
  ) {}

  async createWithLogin(dto: CreateStaffWithUserDto, context: RequestContext): Promise<StaffWithUserResponseDto> {
    const email = normaliseEmail(dto.email);
    assertDeliverableEmail(email);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const existingStaff = await this.staffService.getStaffByEmail(email, context);
    if (existingStaff && existingStaff.staffUniqueId !== dto.staffUniqueId) throw emailInUse();
    const existingUser = await this.userByEmail(client, email, context);
    // A user with the email is in use unless an earlier attempt of this request made it.
    if (existingUser && (!existingStaff || (existingUser.staffId && existingUser.staffId !== existingStaff.staffId))) throw emailInUse();

    if (existingUser && (await isStudentOnlyLogin(this.dynamoDBClient, client, context.tenantId, existingUser))) throw emailIsStudentLogin();

    const staff = existingStaff ?? await this.staffService.createStaff({ ...dto, email, userId: undefined }, context);
    const userId = existingUser?.userId ?? await this.createUser(dto, email, context);
    await this.link(client, staff.staffId, userId, context);
    await this.syncActiveAssignments(client, staff, userId, context);

    this.logger.log({ action: 'staff_account.created_with_login', replay: !!existingStaff });
    return { staff: { ...staff, userId }, userId, userCreated: true };
  }

  /**
   * CORE-7.B02 (LC-08) — give an existing staff member a login. A user of
   * this tenant with the staff member's email is linked (unless it backs
   * other staff); otherwise a TenantUser is created and invited. Refused for
   * a staff member who already has one (409 STAFF_ALREADY_HAS_LOGIN), or who
   * is not employed (409 STAFF_NOT_ACTIVE).
   */
  async giveLogin(staffId: string, dto: CreateStaffAccountDto, context: RequestContext): Promise<StaffAccountResultDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const staff = await this.dynamoDBClient.getItem<Staff>(client, context.tenantId, StaffKeyBuilder.staff(staffId));
    if (!staff) throw new NotFoundException('Staff member not found');
    if (staff.userId) throw new ConflictException({ code: 'STAFF_ALREADY_HAS_LOGIN', message: 'This staff member already has a login' });
    assertAssignable(staff);
    const wanted = dto.role ? await this.roleToGive(client, staff, dto.role, dto.schoolId, context) : undefined;

    const email = normaliseEmail(staff.email);
    const existing = await this.userByEmail(client, email, context);
    if (!existing) assertDeliverableEmail(email);
    if (existing?.staffId && existing.staffId !== staffId) {
      throw new ConflictException({ code: 'USER_LINKED_TO_OTHER_STAFF', message: `${maskEmail(email)} already signs in as another staff member` });
    }
    if (existing && (await isStudentOnlyLogin(this.dynamoDBClient, client, context.tenantId, existing))) throw emailIsStudentLogin();
    const userId = existing?.userId
      ?? await this.createUser({ firstName: staff.firstName, lastSurname: staff.lastSurname, globalRole: 'TenantUser', temporaryPassword: dto.temporaryPassword }, email, context);
    await this.link(client, staffId, userId, context);
    await this.syncActiveAssignments(client, staff, userId, context);

    const outcome = existing ? 'linked' : 'created';
    this.logger.log({ action: 'staff_account.login_given', outcome });
    const roleGiven = wanted ? await this.giveRole(userId, wanted, context) : undefined;
    return { staffId, userId, outcome, accessStatus: existing ? accessStatusOf(existing) : 'invited', ...(wanted && { roleGiven }) };
  }

  /** Refuses before anything is written, so a request that names a role never leaves a login without it for a reason known up front. */
  private async roleToGive(
    client: DynamoDBDocumentClient,
    staff: Staff,
    role: NonNullable<CreateStaffAccountDto['role']>,
    schoolId: string | undefined,
    context: RequestContext,
  ) {
    if (!(await academicFlagOn('acadLoginRole', context.tenantId))) {
      throw new BadRequestException({ code: 'LOGIN_ROLE_DISABLED', message: 'Choosing a role with a login is not switched on' });
    }
    const assignments = await this.activeAssignments(client, staff as unknown as StaffResponseDto, context);
    const schools = [...new Set(assignments.map((a) => a.schoolId))];
    const school = schoolId ?? (schools.length === 1 ? schools[0] : undefined);
    if (!school) throw new BadRequestException({ code: 'LOGIN_ROLE_SCHOOL_REQUIRED', message: 'Name the school the role applies at' });
    if (!schools.includes(school)) {
      throw new BadRequestException({ code: 'LOGIN_ROLE_SCHOOL_NOT_ASSIGNED', message: 'This person has no active assignment at that school' });
    }
    const fromJob = assignments.some((a) => a.schoolId === school && staffRoleToSchoolRole(a.role as StaffRole) === role);
    return { schoolId: school, role, fromJob };
  }

  private async giveRole(
    userId: string,
    wanted: { schoolId: string; role: NonNullable<CreateStaffAccountDto['role']>; fromJob: boolean },
    context: RequestContext,
  ): Promise<boolean> {
    if (wanted.fromJob) return true;
    try {
      await this.rolesService.assignRole(userId, { schoolId: wanted.schoolId, role: wanted.role }, context);
      return true;
    } catch (err: unknown) {
      const held = await this.rolesService.getRole(userId, wanted.schoolId, context).catch(() => undefined);
      if (held?.isActive && effectiveSchoolRoles(held).includes(wanted.role)) return true;
      this.logger.error({ action: 'staff_account.role_not_given', error: err instanceof Error ? err.name : 'unknown' });
      return false;
    }
  }

  private async createUser(
    dto: Pick<CreateStaffWithUserDto, 'firstName' | 'lastSurname' | 'globalRole' | 'temporaryPassword'>,
    email: string,
    context: RequestContext,
  ): Promise<string> {
    try {
      const user = await this.usersService.createUser(
        { email, firstName: dto.firstName, lastName: dto.lastSurname, globalRole: dto.globalRole, temporaryPassword: dto.temporaryPassword } as never,
        context,
      );
      return user.userId;
    } catch (err: unknown) {
      if (err instanceof ConflictException) throw emailInUse();
      throw err;
    }
  }

  private async userByEmail(client: DynamoDBDocumentClient, email: string, context: RequestContext): Promise<User | null> {
    const found = await this.usersService.lookupByEmail(email, context);
    return found ? this.dynamoDBClient.getItem<User>(client, context.tenantId, EntityKeyBuilder.user(found.userId)) : null;
  }

  /**
   * Both links in one write; a link to someone else on either side is 409 STAFF_USER_LINK_CONFLICT.
   * #2842 — uses consistent reads, reconciles a sole complete eligible photo via `reconcilePhotoForLink`,
   * fences both rows on their observed version and photo snapshots, and increments `version`.
   */
  async link(client: DynamoDBDocumentClient, staffId: string, userId: string, context: RequestContext): Promise<void> {
    const table = this.dynamoDBClient.getTableName();
    const now = new Date().toISOString();
    const [staff, user] = await Promise.all([
      this.dynamoDBClient.getItem<Staff>(client, context.tenantId, StaffKeyBuilder.staff(staffId), true),
      this.dynamoDBClient.getItem<User>(client, context.tenantId, EntityKeyBuilder.user(userId), true),
    ]);
    if (!staff) throw new NotFoundException('Staff member not found');
    if (!user) throw new NotFoundException('User not found');

    const reconciliation = reconcilePhotoForLink(staff, user);
    const staffVer = versionCondition(staff.version, 's');
    const userVer = versionCondition(user.version, 'u');
    const staffPhotoCond = photoSnapshotCondition(staff, 's');
    const userPhotoCond = photoSnapshotCondition(user, 'u');

    const staffValues: Record<string, unknown> = {
      ':userId': userId,
      ':now': now,
      ':by': context.userId,
      ':zero': 0,
      ':one': 1,
      ...staffVer.ExpressionAttributeValues,
      ...staffPhotoCond.ExpressionAttributeValues,
    };
    let staffExpr = 'SET userId = :userId, updatedAt = :now, updatedBy = :by, #ver_s = if_not_exists(#ver_s, :zero) + :one';
    if (reconciliation.target === 'staff') {
      staffExpr += ', photoKey = :photoKey, photoVersion = :photoVersion';
      staffValues[':photoKey'] = reconciliation.photoKey;
      staffValues[':photoVersion'] = reconciliation.photoVersion;
    }

    const userValues: Record<string, unknown> = {
      ':staffId': staffId,
      ':now': now,
      ':by': context.userId,
      ':zero': 0,
      ':one': 1,
      ...userVer.ExpressionAttributeValues,
      ...userPhotoCond.ExpressionAttributeValues,
    };
    let userExpr = 'SET staffId = :staffId, updatedAt = :now, updatedBy = :by, #ver_u = if_not_exists(#ver_u, :zero) + :one';
    if (reconciliation.target === 'user') {
      userExpr += ', photoKey = :photoKey, photoVersion = :photoVersion';
      userValues[':photoKey'] = reconciliation.photoKey;
      userValues[':photoVersion'] = reconciliation.photoVersion;
    }

    try {
      await withTransientRetry(() =>
        this.dynamoDBClient.transactWrite(client, [
          {
            Update: {
              TableName: table,
              Key: { tenantId: context.tenantId, entityKey: StaffKeyBuilder.staff(staffId) },
              UpdateExpression: staffExpr,
              ConditionExpression: `attribute_exists(entityKey) AND (attribute_not_exists(userId) OR userId = :userId) AND ${staffVer.ConditionExpression} AND ${staffPhotoCond.ConditionExpression}`,
              ExpressionAttributeNames: { ...staffVer.ExpressionAttributeNames, ...staffPhotoCond.ExpressionAttributeNames },
              ExpressionAttributeValues: staffValues,
            },
          },
          {
            Update: {
              TableName: table,
              Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.user(userId) },
              UpdateExpression: userExpr,
              ConditionExpression: `attribute_exists(entityKey) AND (attribute_not_exists(staffId) OR staffId = :staffId) AND ${userVer.ConditionExpression} AND ${userPhotoCond.ConditionExpression}`,
              ExpressionAttributeNames: { ...userVer.ExpressionAttributeNames, ...userPhotoCond.ExpressionAttributeNames },
              ExpressionAttributeValues: userValues,
            },
          },
        ]),
      );
    } catch (err: unknown) {
      throwMappedDdbWriteError(
        err,
        'STAFF_USER_LINK_CONFLICT',
        'The staff member or the user is already linked or changed while linking',
      );
    }
  }

  /** The staff roles of every active assignment (rows, and legacy embedded ones at schools without a row). */
  async syncActiveAssignments(client: DynamoDBDocumentClient, staff: Pick<StaffResponseDto, 'staffId' | 'schoolAssignments'>, userId: string, context: RequestContext, strict = false): Promise<number> {
    const assignments = await this.activeAssignments(client, staff, context);
    for (const a of assignments) {
      const args = [userId, a.schoolId, a.role as StaffRole, context, staff.staffId] as const;
      if (strict) await this.roleSync.syncRoleAssignmentOrThrow(...args);
      else await this.roleSync.syncRoleAssignment(...args);
    }
    return assignments.length;
  }

  private async activeAssignments(client: DynamoDBDocumentClient, staff: Pick<StaffResponseDto, 'staffId' | 'schoolAssignments'>, context: RequestContext): Promise<AssignmentRow[]> {
    const rows: AssignmentRow[] = [];
    let cursor: Record<string, unknown> | undefined;
    do {
      const page = await this.dynamoDBClient.query<AssignmentRow>(
        client, context.tenantId, `STAFF#${staff.staffId}#ASSIGN#`, 'entityType = :entityType', { ':entityType': 'STAFF_ASSIGNMENT' }, undefined, 500, cursor,
      );
      rows.push(...page.items.filter((a) => a.assignmentStatus === 'active'));
      cursor = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString()) : undefined;
    } while (cursor);
    const rowSchools = new Set(rows.map((a) => a.schoolId));
    return [
      ...rows,
      ...(staff.schoolAssignments ?? []).filter((a) => !a.endDate && !rowSchools.has(a.schoolId)),
    ];
  }

  /**
   * `PATCH /staff/:staffId/account` with `action: 'rebind_user'`.
   * Atomically unlinks any previous unused/disabled (or explicitly confirmed)
   * login from `staff`, links `staff` to `targetUserId` (syncing `staff.email`
   * and eligible profile photo), and syncs active school assignments onto
   * `targetUserId` without stripping its globalRole (e.g. TenantAdmin).
   */
  async rebindLogin(staffId: string, dto: RebindStaffLoginDto, context: RequestContext): Promise<RebindStaffLoginResultDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const staff = await this.dynamoDBClient.getItem<Staff>(client, context.tenantId, StaffKeyBuilder.staff(staffId), true);
    if (!staff) throw new NotFoundException('Staff member not found');
    assertAssignable(staff);

    const targetUser = await this.dynamoDBClient.getItem<User>(client, context.tenantId, EntityKeyBuilder.user(dto.targetUserId), true);
    if (!targetUser) throw new NotFoundException('Target user not found');
    if (targetUser.status === 'inactive') {
      throw new ConflictException({ code: 'USER_DISABLED', message: 'Cannot link staff to a disabled user account' });
    }
    if (await isStudentOnlyLogin(this.dynamoDBClient, client, context.tenantId, targetUser)) {
      throw emailIsStudentLogin();
    }
    if (targetUser.staffId && targetUser.staffId !== staffId) {
      throw new ConflictException({ code: 'STAFF_USER_LINK_CONFLICT', message: 'Target user is already linked to another staff member' });
    }

    // One staff record per email and per login, including rows that name a user without the back link.
    const email = normaliseEmail(targetUser.email);
    const sameEmail = await this.staffService.getStaffByEmail(email, context);
    if (sameEmail && sameEmail.staffId !== staffId) throw emailInUse();
    const namedBy = await this.dynamoDBClient.firstMatch<Staff>(client, context.tenantId, 'STAFF#', {
      filterExpression: 'entityType = :entityType AND userId = :userId AND staffId <> :staffId',
      expressionAttributeValues: { ':entityType': 'STAFF', ':userId': targetUser.userId, ':staffId': staffId },
    });
    if (namedBy) {
      throw new ConflictException({ code: 'STAFF_USER_LINK_CONFLICT', message: 'Target user is already linked to another staff member' });
    }

    if (staff.userId === targetUser.userId && targetUser.staffId === staffId) {
      await this.syncRolesOrFail(client, staff, targetUser.userId, context);
      return {
        staffId,
        userId: targetUser.userId,
        email: targetUser.email,
        accessStatus: accessStatusOf(targetUser),
        outcome: 'already_linked',
      };
    }

    const oldUserId = staff.userId;
    let oldUser: User | null = null;
    if (oldUserId && oldUserId !== targetUser.userId) {
      oldUser = await this.dynamoDBClient.getItem<User>(client, context.tenantId, EntityKeyBuilder.user(oldUserId), true);
      if (oldUser) {
        if (oldUser.userId === context.userId) {
          throw new ConflictException({ code: 'CANNOT_UNLINK_SELF', message: 'You cannot unlink your own active login from a staff record' });
        }
        const oldUsed = oldUser.status === 'active' || Boolean(oldUser.lastLoginAt);
        if (oldUsed && !dto.confirmUnlinkActive) {
          throw new ConflictException({
            code: 'OLD_LOGIN_ACTIVE',
            message: 'The currently linked login has already signed in; confirm unlinking it before rebinding',
          });
        }
      }
    }

    const table = this.dynamoDBClient.getTableName();
    const now = new Date().toISOString();
    const reconciliation = reconcilePhotoForLink(staff, targetUser);
    const staffVer = versionCondition(staff.version, 's');
    const targetVer = versionCondition(targetUser.version, 'u');
    const staffPhotoCond = photoSnapshotCondition(staff, 's');
    const targetPhotoCond = photoSnapshotCondition(targetUser, 'u');

    const staffValues: Record<string, unknown> = {
      ':userId': targetUser.userId,
      ':email': email,
      ':gsi2pk': StaffKeyBuilder.emailLookup(email),
      ':now': now,
      ':by': context.userId,
      ':zero': 0,
      ':one': 1,
      ...staffVer.ExpressionAttributeValues,
      ...staffPhotoCond.ExpressionAttributeValues,
    };
    let staffCond = `attribute_exists(entityKey) AND ${staffVer.ConditionExpression} AND ${staffPhotoCond.ConditionExpression}`;
    if (oldUserId) {
      staffCond += ' AND userId = :oldUserId';
      staffValues[':oldUserId'] = oldUserId;
    } else {
      staffCond += ' AND attribute_not_exists(userId)';
    }
    let staffExpr = 'SET userId = :userId, email = :email, gsi2pk = :gsi2pk, updatedAt = :now, updatedBy = :by, #ver_s = if_not_exists(#ver_s, :zero) + :one';
    if (reconciliation.target === 'staff') {
      staffExpr += ', photoKey = :photoKey, photoVersion = :photoVersion';
      staffValues[':photoKey'] = reconciliation.photoKey;
      staffValues[':photoVersion'] = reconciliation.photoVersion;
    }

    const targetValues: Record<string, unknown> = {
      ':staffId': staffId,
      ':now': now,
      ':by': context.userId,
      ':zero': 0,
      ':one': 1,
      ...targetVer.ExpressionAttributeValues,
      ...targetPhotoCond.ExpressionAttributeValues,
    };
    let targetExpr = 'SET staffId = :staffId, updatedAt = :now, updatedBy = :by, #ver_u = if_not_exists(#ver_u, :zero) + :one';
    if (reconciliation.target === 'user') {
      targetExpr += ', photoKey = :photoKey, photoVersion = :photoVersion';
      targetValues[':photoKey'] = reconciliation.photoKey;
      targetValues[':photoVersion'] = reconciliation.photoVersion;
    }

    const txItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
      {
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: StaffKeyBuilder.staff(staffId) },
          UpdateExpression: staffExpr,
          ConditionExpression: staffCond,
          ExpressionAttributeNames: { ...staffVer.ExpressionAttributeNames, ...staffPhotoCond.ExpressionAttributeNames },
          ExpressionAttributeValues: staffValues,
        },
      },
      {
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.user(targetUser.userId) },
          UpdateExpression: targetExpr,
          ConditionExpression: `attribute_exists(entityKey) AND (attribute_not_exists(staffId) OR staffId = :staffId) AND ${targetVer.ConditionExpression} AND ${targetPhotoCond.ConditionExpression}`,
          ExpressionAttributeNames: { ...targetVer.ExpressionAttributeNames, ...targetPhotoCond.ExpressionAttributeNames },
          ExpressionAttributeValues: targetValues,
        },
      },
    ];

    // A login that already backs another staff record keeps its link and that record's access.
    const unlink = oldUserId && oldUserId !== targetUser.userId && (!oldUser?.staffId || oldUser.staffId === staffId);
    if (unlink && oldUser) {
      const oldVer = versionCondition(oldUser.version, 'o');
      txItems.push({
        Update: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.user(oldUser.userId) },
          UpdateExpression: 'SET updatedAt = :now, updatedBy = :by, #ver_o = if_not_exists(#ver_o, :zero) + :one REMOVE staffId',
          ConditionExpression: `attribute_exists(entityKey) AND (attribute_not_exists(staffId) OR staffId = :staffId) AND ${oldVer.ConditionExpression}`,
          ExpressionAttributeNames: oldVer.ExpressionAttributeNames,
          ExpressionAttributeValues: {
            ':staffId': staffId,
            ':now': now,
            ':by': context.userId,
            ':zero': 0,
            ':one': 1,
            ...oldVer.ExpressionAttributeValues,
          },
        },
      });
    }
    const outbox = new IdentityOutbox(this.dynamoDBClient);
    const cleanup = unlink
      ? newOutboxItem<StaffLoginUnlinkedPayload>(context.tenantId, STAFF_LOGIN_UNLINKED, { userId: oldUserId, actorUserId: context.userId })
      : undefined;
    if (cleanup) txItems.push(outbox.transactPut(cleanup));
    txItems.push({
      Put: {
        TableName: table,
        Item: peopleAuditRow(context, {
          action: 'STAFF_LOGIN_SWITCHED',
          target: userAuditTarget(targetUser.userId).target,
          subject: { userId: targetUser.userId, staffId },
          before: { userId: oldUserId ?? null },
          after: { userId: targetUser.userId },
        }),
      },
    });

    try {
      await withTransientRetry(() => this.dynamoDBClient.transactWrite(client, txItems));
    } catch (err: unknown) {
      throwMappedDdbWriteError(
        err,
        'STAFF_USER_LINK_CONFLICT',
        'The staff member or user changed while rebinding the login; try again',
      );
    }

    if (cleanup) {
      await outbox
        .deliver(cleanup, { [STAFF_LOGIN_UNLINKED]: () => this.usersService.endUnlinkedStaffLoginAccess(oldUserId!, context) })
        .catch((err: unknown) => this.logger.warn({ action: 'staff_account.old_login_cleanup_deferred', error: (err as Error).name }));
    }
    await this.syncRolesOrFail(client, staff, targetUser.userId, context);
    this.logger.log({ action: 'staff_account.rebound', staffId, previousUserId: oldUserId ?? null, targetUserId: targetUser.userId });
    return {
      staffId,
      userId: targetUser.userId,
      ...(oldUserId && { previousUserId: oldUserId }),
      email,
      accessStatus: accessStatusOf(targetUser),
      outcome: 'rebound',
    };
  }

  /** A switch that leaves the new login without its school role must not read as done; sending it again repairs it. */
  private async syncRolesOrFail(client: DynamoDBDocumentClient, staff: Staff, userId: string, context: RequestContext): Promise<void> {
    try {
      await this.syncActiveAssignments(client, staff, userId, context, true);
    } catch (err: unknown) {
      this.logger.error({ action: 'staff_account.rebind_role_sync_failed', staffId: staff.staffId, error: (err as Error).name });
      throw new ServiceUnavailableException({
        code: 'ROLE_SYNC_FAILED',
        message: 'The login was switched but its school access was not set; try again',
      });
    }
  }
}
