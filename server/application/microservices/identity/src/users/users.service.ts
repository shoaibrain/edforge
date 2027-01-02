/**
 * Users Service - User management with Cognito + DynamoDB
 */

import { queryEveryPage } from '../common/services/query-pages';
import type { StaffAssignment } from '../common/entities/staff-assignment.entity';
import {
  ForbiddenException,
  Injectable,
  Logger,
  Inject,
  forwardRef,
  NotFoundException,
  ConflictException,
  BadRequestException,
  InternalServerErrorException,
} from '@nestjs/common';
import {
  CognitoIdentityProviderClient,
  AdminCreateUserCommand,
  AdminGetUserCommand,
  AdminUpdateUserAttributesCommand,
  AdminDisableUserCommand,
  AdminEnableUserCommand,
  AdminDeleteUserCommand,
  ListUsersInGroupCommand,
  AdminAddUserToGroupCommand,
  CreateGroupCommand,
  GetGroupCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { v4 as uuid } from 'uuid';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { DynamoDBDocumentClient, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import type { Person } from '../common/entities/person.entity';
import { personWrite, type PersonChange } from '../common/services/person-writer';
import { IdentityEventsService } from '../common/services/identity-events.service';
import { AcademicsContactMarksReaderService } from '../common/services/academics-contact-marks-reader.service';
import { IdentityAnalyticsEventsService } from '../common/services/identity-analytics-events.service';
import { AnalyticsEventsService } from '@app/analytics-events';
import { AuditLoggerService, maskEmail } from '@app/logger';
import { accountStatusOf, recordPresence, setPresenceHidden, type CognitoAccountState } from './account-status';
import { activityBand, presenceBand, visibleUsers, type PresenceItem, type SchoolMember } from './presence';
import type { WorkspaceSettings } from '../common/entities/workspace-settings.entity';
import { emailInUse } from '../common/errors/email-in-use';
import { emailIsStudentLogin, isStudentOnlyLogin } from '../common/services/student-login';
import { assertDeliverableEmail, assertNoPlaceholderLogin } from '../common/errors/email-not-deliverable';
import { InvitationHistory, invitationRow } from './invitations';
import { deliverInvite } from './invite-delivery';
import { assertContactable, contactRestricted, tenantSchoolIds } from './contact-allowed';
import {
  VERSION_CONFLICT, localIsoDate, TEST_SINK_PREFIX, testSinkActive, testSinkMessages, type TestSinkMessage, type TestSinkRow } from '@app/common-utils';
import { tenantTimeZone } from '../common/services/tenant-time-zone';
import { UserTimeline } from './user-timeline';
import { AuthService } from '../auth/auth.service';
import { versionCondition } from '../profile-photos/photo-link-policy';
import { StaffService } from '../staff/staff.service';
import {
  User,
  UserPreferences,
  createDefaultPreferences,
} from '../common/entities/user.entity';
import {
  EntityKeyBuilder,
  GSIKeyBuilder,
  RequestContext,
  PaginatedResult,
  GlobalRole,
  SchoolRole,
} from '../common/entities/base.entity';
import { RoleAssignment, effectiveSchoolRoles, USER_DEACTIVATED_REASON } from '../common/entities/role-assignment.entity';
import { Tenant } from '../common/entities/tenant.entity';
import { School } from '../common/entities/school.entity';
import { liveGrants, RoleSyncService } from '../roles/role-sync.service';
import {
  academicFlagOn, clampLimit, decodeKey, decodeOffset, encodeKey, flag, normaliseEmail, recordCoreMetric, versionConflictOr, versionGuardIfOn, withGuard,
  QUERY_PAGE_SIZE, queryMatches, TABLE_KEY_NAMES, tableItemKey, normalizeSearch, searchTerm,
} from '@app/common-utils';
import { StaffRole, StaffKeyBuilder, type Staff } from '../common/entities/staff.entity';
import type {
  CreateUserDto,
  CreateParentAccountDto,
  ParentAccountResponseDto,
  CreateStudentAccountDto,
  StudentAccountResponseDto,
  UpdateUserDto,
  UserResponseDto,
  UpdatePreferencesDto,
  SchoolAssignmentDto,
  SchoolUserLookupResponseDto,
  UserInvitationListDto,
  UserTimelinePageDto,
  UserTimelineQueryDto,
  SendInvitationResultDto,
  AccountStatus,
  UserListQueryDto,
  UserListPageDto,
  UserSchoolRolesDto,
  UserSummaryDto,
} from '@aibrains/shared-types';
import { PeopleAuditService,
  peopleAuditRow, roleAuditSnapshot, roleAuditTarget, userAuditSnapshot, userAuditTarget } from '../common/services/people-audit.service';
import { photoFieldsOf } from '../profile-photos/photo-url';

/** Schools a user no longer works in; left out of `GET /users/me` (#1628 R4B-1). */
const RETIRED_SCHOOL_STATUSES = new Set<string>(['inactive', 'closed', 'archived']);

@Injectable()
export class UsersService {
  private readonly contactMarks: AcademicsContactMarksReaderService;
  private readonly logger = new Logger(UsersService.name);
  private readonly cognitoClient: CognitoIdentityProviderClient;
  private readonly userPoolId: string;
  private readonly auditLogger: AuditLoggerService;
  /** CORE-4.B12 — one people audit row per account change. */
  readonly peopleAudit: PeopleAuditService;
  /** CORE-8.B03 — invitation history rows. */
  readonly invitations: InvitationHistory;
  private readonly timelineReader: UserTimeline;

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: IdentityEventsService,
    @Inject(forwardRef(() => AuthService))
    private readonly authService: AuthService,
    @Inject(forwardRef(() => StaffService))
    private readonly staffService: StaffService,
    private readonly roleSyncService: RoleSyncService,
    private readonly analytics: IdentityAnalyticsEventsService,
    private readonly analyticsRaw: AnalyticsEventsService,
  ) {
    this.contactMarks = new AcademicsContactMarksReaderService();
    this.peopleAudit = new PeopleAuditService(dynamoDBClient);
    this.invitations = new InvitationHistory(dynamoDBClient);
    this.timelineReader = new UserTimeline(dynamoDBClient);
    this.auditLogger = new AuditLoggerService('identity-service');
    // Layer 4.6 bridge: wire the analytics emitter into the (locally-built)
    // AuditLogger so `AuditLogged` events land on the bus alongside the
    // existing CloudWatch audit log.
    this.auditLogger.setAnalyticsEventsService(this.analyticsRaw);
    this.cognitoClient = new CognitoIdentityProviderClient({
      region: process.env.AWS_REGION,
    });
    this.userPoolId = process.env.COGNITO_USER_POOL_ID;
  }

  /**
   * Create a new user in Cognito and DynamoDB
   */
  async createUser(
    createUserDto: CreateUserDto,
    context: RequestContext,
    marks: Pick<User, 'studentLoginFor'> = {},
  ): Promise<UserResponseDto> {
    const { tenantId } = context;
    const email = normaliseEmail(createUserDto.email);
    assertDeliverableEmail(email);
    // CORE-8.B04 (POL-10 recommended default A, unsigned) — with inviteOnlyAccounts on, Cognito generates every temporary password.
    if (createUserDto.temporaryPassword && (await flag('identity', 'inviteOnlyAccounts')) === 'on') {
      throw new BadRequestException({ code: 'TEMPORARY_PASSWORD_NOT_ALLOWED', message: 'The invitation carries a generated temporary password; an admin-chosen one is not accepted' });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Check if user already exists in DynamoDB
    const existingUser = await this.dynamoDBClient.queryGSI<User>(
      client,
      'GSI1',
      GSIKeyBuilder.emailLookup(email),
      `TENANT#${tenantId}`,
      'eq'
    );

    if (existingUser.items.length > 0) {
      throw emailInUse();
    }
    await assertContactable(this.contactMarks, this.dynamoDBClient, client, tenantId, {
      userId: 'new-login', email, phone: createUserDto.phone, firstName: createUserDto.firstName, lastName: createUserDto.lastName,
    });

    try {
      // Look up tenant metadata for tier
      const tenantMeta = await this.dynamoDBClient.getItem<Tenant>(
        client,
        tenantId,
        EntityKeyBuilder.tenantMetadata()
      );
      const tenantTier = tenantMeta?.tier || 'basic'; // TODO: using || with basic as default; is it the correct and safe? potential bug

      // 1. Create the Cognito user without its invitation (CORE-8.B06: the
      //    invitation goes out once the rows exist), or adopt one this tenant
      //    already has that never got its USER row (an earlier attempt failed).
      const cognitoAccount = await this.createOrAdoptCognitoUser(email, tenantId, tenantTier, createUserDto, tenantMeta?.name);
      const userId = cognitoAccount.userId;
      const now = new Date().toISOString();

      // 2. Ensure tenant group exists in Cognito
      try {
        await this.cognitoClient.send(new GetGroupCommand({
          UserPoolId: this.userPoolId,
          GroupName: tenantId,
        }));
      } catch {
        await this.cognitoClient.send(new CreateGroupCommand({
          UserPoolId: this.userPoolId,
          GroupName: tenantId,
          Description: `Tenant group: ${tenantId}`,
        }));
      }

      // 3. Add user to tenant group
      await this.cognitoClient.send(new AdminAddUserToGroupCommand({
        UserPoolId: this.userPoolId,
        Username: email,
        GroupName: tenantId,
      }));

      // 4. Create user in DynamoDB
      const user: User = {
        tenantId,
        entityKey: EntityKeyBuilder.user(userId),
        entityType: 'USER',
        userId,
        email,
        cognitoUsername: email,
        cognitoSub: userId,
        firstName: createUserDto.firstName,
        lastName: createUserDto.lastName,
        phone: createUserDto.phone,
        globalRole: createUserDto.globalRole || 'TenantUser',
        status: 'pending',
        lastInvitedAt: now,
        ...marks,
        gsi1pk: GSIKeyBuilder.emailLookup(email),
        gsi1sk: `TENANT#${tenantId}`,
        createdAt: now,
        createdBy: context.userId,
        updatedAt: now,
        updatedBy: context.userId,
        version: 1,
      };

      // 5. The rows (user, invitation, preferences); if they cannot be written,
      //    a Cognito user created by this request is removed again.
      try {
        await this.dynamoDBClient.putItem(client, user);
        await this.dynamoDBClient.putItem(client, invitationRow(tenantId, userId, 'created', context.userId, now));
        await this.dynamoDBClient.putItem(client, createDefaultPreferences(tenantId, userId, context.userId));
      } catch (rowError: unknown) {
        if (cognitoAccount.created) {
          await this.cognitoClient.send(new AdminDeleteUserCommand({ UserPoolId: this.userPoolId, Username: email })).catch((cleanupError: unknown) =>
            this.logger.error(`Could not remove the Cognito user after a failed create: ${(cleanupError as Error).message}`));
        }
        throw rowError;
      }

      // 6. Send the invitation now that the account exists; a failure leaves it for a resend (8.B04).
      await deliverInvite(this.inviteDeps(), client, tenantId, {
        username: email, template: 'invite', ref: userId, temporaryPassword: createUserDto.temporaryPassword,
      }).catch((inviteError: unknown) => {
        recordCoreMetric('InvitationSendFailed', { service: 'identity' });
        this.logger.error(`Invitation not sent for ${maskEmail(email)}: ${(inviteError as Error).message}`);
      });

      this.logger.log(`User created: ${userId}${cognitoAccount.created ? '' : ' (adopted Cognito user)'}`);

      // 6. Auto-create linked Staff record if staff context is provided
      if (createUserDto.schoolId && createUserDto.staffRole) {
        try {
          const staffResponse = await this.staffService.createStaff(
            {
              userId,
              staffUniqueId: userId,  // Use userId as staffUniqueId for auto-created staff
              firstName: createUserDto.firstName,
              lastSurname: createUserDto.lastName,
              primarySchoolId: createUserDto.schoolId,
              role: createUserDto.staffRole,
              employmentType: 'full_time',
              hireDate: localIsoDate(await tenantTimeZone(this.dynamoDBClient, context)),
              email,
              departmentId: createUserDto.departmentId,
            },
            context
          );

          // putStaffWithPrimary already wrote staffId onto the User row atomically.
          user.staffId = staffResponse.staffId;
          this.logger.log(`Staff auto-created for user ${userId}: staffId=${staffResponse.staffId}`);

          // Sync ABAC role assignment so the user can see the school in Shell
          await this.roleSyncService.syncRoleAssignment(
            userId,
            createUserDto.schoolId,
            createUserDto.staffRole as StaffRole,
            context,
            staffResponse.staffId,
          );
        } catch (staffError: any) {
          // Graceful degradation: User is created even if Staff creation fails
          this.logger.error(
            `Failed to auto-create staff for user ${userId} (${maskEmail(email)}): ${staffError.message}`,
            staffError.stack
          );
        }
      }

      // 7. Publish user created event (non-blocking)
      this.eventsService.publishUserCreated(
        tenantId,
        userId,
        email,
        user.globalRole
      ).catch(err => this.logger.error('Failed to publish UserCreated event', err));

      // 8. Audit log
      this.auditLogger.logUserCreated(
        { tenantId, userId: context.userId, userEmail: context.email },
        userId,
        email,
        user.globalRole
      );

      // Layer 4.5 — analytics UserCreated (non-blocking).
      this.analytics.emitUserCreated({
        tenantId,
        userId,
        rawRole: user.globalRole,
        metadata: {
          email,
          createdBy: context.userId,
          globalRole: user.globalRole,
        },
      });

      await this.peopleAudit.record(context, {
        action: 'USER_CREATED',
        ...userAuditTarget(userId, createUserDto.schoolId),
        after: userAuditSnapshot(user),
      });
      return this.toUserResponse(user);
    } catch (error: any) {
      if (error instanceof ConflictException) {
        throw error;
      }
      this.logger.error(`Failed to create user: ${error.message}`, error.stack);
      throw new InternalServerErrorException('Failed to create user');
    }
  }

  /**
   * Get user by ID
   */
  async getUser(
    userId: string,
    context: RequestContext
  ): Promise<UserResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const user = await this.dynamoDBClient.getItem<User>(
      client,
      context.tenantId,
      EntityKeyBuilder.user(userId)
    );

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return this.toUserResponse(user, await this.cognitoState(user));
  }

  /** #2398 — the test sink's emails; a tenant that does not sink gets 404, so the route says nothing about real tenants. */
  async testSink(context: RequestContext, opts: { since?: string; to?: string }): Promise<{ items: TestSinkMessage[] }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const readTag = async () => (await this.dynamoDBClient.getItem<{ tenantTag?: string }>(client, context.tenantId, EntityKeyBuilder.tenantMetadata()))?.tenantTag;
    if (!(await testSinkActive('acadTestSinkEmail', context.tenantId, readTag))) throw new NotFoundException();
    if (opts.since !== undefined && Number.isNaN(Date.parse(opts.since))) throw new BadRequestException({ code: 'INVALID_SINCE', message: 'since must be an ISO date-time' });
    const rows: TestSinkRow[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this.dynamoDBClient.query<TestSinkRow>(client, context.tenantId, TEST_SINK_PREFIX, undefined, undefined, undefined, 500, start);
      rows.push(...page.items);
      start = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString('utf8')) : undefined;
    } while (start && rows.length < 2000);
    return { items: testSinkMessages(rows, { since: opts.since && new Date(opts.since).toISOString(), to: opts.to }) };
  }

  private inviteDeps() {
    return { ddb: this.dynamoDBClient, cognito: this.cognitoClient, userPoolId: this.userPoolId };
  }

  /**
   * CORE-8.B04 (LC-09; POL-10) — send a user's invitation again. Cognito's
   * `MessageAction: 'RESEND'` mails a new generated temporary password and
   * restarts its validity, so the same call serves an invitation that is
   * still open (`resent`) and one that has lapsed (`reissued`). An account
   * that is active or disabled is refused (409). The invitation row,
   * `lastInvitedAt` and a people-audit row are written.
   */
  async sendInvitation(userId: string, context: RequestContext): Promise<SendInvitationResultDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const user = await this.dynamoDBClient.getItem<User>(client, context.tenantId, EntityKeyBuilder.user(userId));
    if (!user) throw new NotFoundException('User not found');
    const status = accountStatusOf(user, await this.cognitoState(user));
    if (status === 'active') throw new ConflictException({ code: 'ACCOUNT_ALREADY_ACTIVE', message: 'This user has already signed in; there is no invitation to send' });
    if (status === 'disabled') throw new ConflictException({ code: 'ACCOUNT_DISABLED', message: 'Re-enable the account before sending an invitation' });
    assertNoPlaceholderLogin(user.cognitoUsername, user.email);
    await assertContactable(this.contactMarks, this.dynamoDBClient, client, context.tenantId, {
      userId, email: user.email, phone: user.phone, firstName: user.firstName, lastName: user.lastName,
    });

    await deliverInvite(this.inviteDeps(), client, context.tenantId, { username: user.cognitoUsername, template: 'invite-resend', ref: userId });
    const kind = status === 'expired' ? 'reissued' : 'resent';
    const invitation = await this.invitations.record(client, context, userId, kind);
    await this.peopleAudit.record(context, {
      action: 'USER_INVITATION_SENT',
      ...userAuditTarget(userId),
      after: { kind, expiresAt: invitation.expiresAt },
    });
    this.logger.log({ action: 'users.invitation_sent', kind });
    return { userId, invitation, accountStatus: 'invited' };
  }

  /** CORE-8.B03 (LC-09) — the invitations sent to a user, newest first. */
  async listInvitations(userId: string, context: RequestContext): Promise<UserInvitationListDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const user = await this.dynamoDBClient.getItem<User>(client, context.tenantId, EntityKeyBuilder.user(userId));
    if (!user) throw new NotFoundException('User not found');
    return { items: await this.invitations.list(client, context.tenantId, userId) };
  }

  /** CORE-10.B01 (DATA-01) — the user's access timeline, newest first. */
  async timeline(userId: string, query: UserTimelineQueryDto, context: RequestContext): Promise<UserTimelinePageDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const user = await this.dynamoDBClient.getItem<User>(client, context.tenantId, EntityKeyBuilder.user(userId));
    if (!user) throw new NotFoundException('User not found');
    return this.timelineReader.page(client, context.tenantId, userId, query, user.previousUserIds);
  }

  /**
   * List all users for tenant
   */
  async listUsers(
    context: RequestContext,
    limit: number = 50,
    lastEvaluatedKey?: string
  ): Promise<PaginatedResult<UserResponseDto>> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    return this.fillUsersPage(
      context, client, 'entityType = :type', { ':type': 'USER' }, undefined, undefined, limit, lastEvaluatedKey,
    );
  }

  private async updateUserWithPerson(
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    context: RequestContext,
    person: Person,
    change: PersonChange,
    userId: string,
    own: Pick<
      NonNullable<NonNullable<TransactWriteCommandInput['TransactItems']>[number]['Update']>,
      'UpdateExpression' | 'ConditionExpression' | 'ExpressionAttributeNames' | 'ExpressionAttributeValues'
    >,
  ): Promise<User> {
    const table = this.dynamoDBClient.getTableName();
    const key = EntityKeyBuilder.user(userId);
    try {
      await this.dynamoDBClient.transactWrite(client, [
        { Update: { TableName: table, Key: { tenantId: context.tenantId, entityKey: key }, ...own } },
        ...personWrite({ table, person, change, now: new Date().toISOString(), by: context.userId, except: 'user' }),
      ]);
    } catch (err: unknown) {
      const reasons = (err as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons;
      if (!reasons?.some((r) => r.Code === 'ConditionalCheckFailed')) throw err;
      throw new ConflictException({ code: VERSION_CONFLICT, message: 'This record changed after it was read; reload and try again' });
    }
    return (await this.dynamoDBClient.getItem<User>(client, context.tenantId, key, true))!;
  }

  /**
   * Update user
   */
  async updateUser(
    userId: string,
    updateUserDto: UpdateUserDto,
    context: RequestContext
  ): Promise<UserResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Get existing user
    const user = await this.dynamoDBClient.getItem<User>(
      client,
      context.tenantId,
      EntityKeyBuilder.user(userId)
    );

    if (!user) {
      throw new NotFoundException('User not found');
    }
    if (updateUserDto.status === 'inactive' || updateUserDto.status === 'suspended') {
      await this.assertAdminRemains(client, context, user);
    }

    // A login joined to a person is not the only place its name and phone are
    // kept, so those are written with the person or not at all.
    // Forms send unchanged values. The login's copy can be behind the person, so
    // only what differs from it is a change.
    const change: PersonChange = {
      ...(updateUserDto.firstName && updateUserDto.firstName !== user.firstName ? { firstName: updateUserDto.firstName } : {}),
      ...(updateUserDto.lastName && updateUserDto.lastName !== user.lastName ? { lastName: updateUserDto.lastName } : {}),
      ...(updateUserDto.phone !== undefined && updateUserDto.phone !== (user.phone ?? '') ? { phone: updateUserDto.phone } : {}),
    };
    let person: Person | undefined;
    if (user.personId && Object.keys(change).length > 0) {
      person = (await this.dynamoDBClient.getItem<Person>(client, context.tenantId, EntityKeyBuilder.person(user.personId), true)) ?? undefined;
      if (!person) {
        throw new ConflictException({ code: 'PERSON_MISSING', message: 'This account points to a person record that does not exist' });
      }
      if ((change.firstName || change.lastName) && person.staffId && context.globalRole !== 'TenantAdmin') {
        throw new ForbiddenException({ code: 'NAME_ON_STAFF_RECORD', message: 'Your name comes from your staff record; ask an administrator to change it' });
      }
    }

    const updates: string[] = [];
    const values: Record<string, any> = {};
    const names: Record<string, string> = {};

    if (updateUserDto.firstName) {
      updates.push('firstName = :firstName');
      values[':firstName'] = updateUserDto.firstName;
    }

    if (updateUserDto.lastName) {
      updates.push('lastName = :lastName');
      values[':lastName'] = updateUserDto.lastName;
    }

    if (updateUserDto.displayName !== undefined) {
      updates.push('displayName = :displayName');
      values[':displayName'] = updateUserDto.displayName;
    }

    if (updateUserDto.phone !== undefined) {
      updates.push('phone = :phone');
      values[':phone'] = updateUserDto.phone;
    }

    if (updateUserDto.avatarUrl !== undefined) {
      updates.push('avatarUrl = :avatarUrl');
      values[':avatarUrl'] = updateUserDto.avatarUrl;
    }

    if (updateUserDto.address !== undefined) {
      updates.push('address = :address');
      values[':address'] = updateUserDto.address;
    }

    if (updateUserDto.status) {
      // #1544: enabling an account that never signed in restores the
      // invitation, not `active`, or Resend is refused and the invite lapses.
      const status = updateUserDto.status === 'active' && !user.lastLoginAt
        && (await this.cognitoState(user)).userStatus !== 'CONFIRMED'
        ? 'pending'
        : updateUserDto.status;
      updates.push('#status = :status');
      values[':status'] = status;
      names['#status'] = 'status';

      // Sync with Cognito
      if (updateUserDto.status === 'active') {
        await this.cognitoClient.send(new AdminEnableUserCommand({
          UserPoolId: this.userPoolId,
          Username: user.cognitoUsername,
        }));
      } else if (updateUserDto.status === 'inactive' || updateUserDto.status === 'suspended') {
        await this.cognitoClient.send(new AdminDisableUserCommand({
          UserPoolId: this.userPoolId,
          Username: user.cognitoUsername,
        }));
      }
    }

    if (updates.length === 0) {
      return this.toUserResponse(user);
    }

    // Add audit fields
    updates.push('updatedAt = :updatedAt', 'updatedBy = :updatedBy', '#version = #version + :inc');
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;
    values[':inc'] = 1;
    names['#version'] = 'version';

    // Update Cognito attributes
    const cognitoUpdates = [];
    if (updateUserDto.firstName) {
      cognitoUpdates.push({ Name: 'given_name', Value: updateUserDto.firstName });
    }
    if (updateUserDto.lastName) {
      cognitoUpdates.push({ Name: 'family_name', Value: updateUserDto.lastName });
    }

    if (cognitoUpdates.length > 0) {
      await this.cognitoClient.send(new AdminUpdateUserAttributesCommand({
        UserPoolId: this.userPoolId,
        Username: user.cognitoUsername,
        UserAttributes: cognitoUpdates,
      }));
    }

    // Update DynamoDB. CORE-13.B02 (DATA-08) — with `versionCheck` on, only
    // over the version read above.
    const guard = await versionGuardIfOn('identity', user);
    const updatedUser = person
      ? await this.updateUserWithPerson(client, context, person, change, userId, {
          UpdateExpression: `SET ${updates.join(', ')}`,
          ConditionExpression: withGuard('personId = :personId', guard)!,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: { ...values, ...guard?.values, ':personId': person.personId },
        })
      : await this.dynamoDBClient.updateItem<User>(
          client,
          context.tenantId,
          EntityKeyBuilder.user(userId),
          `SET ${updates.join(', ')}`,
          { ...values, ...guard?.values },
          withGuard(undefined, guard),
          names
        ).catch((err: unknown) => versionConflictOr(err, guard));

    // S2 — reactivate the roles that THIS user's deactivation cascaded off.
    // deleteUser() flips every active role to isActive:false with
    // deactivationReason:'User deactivated'; without this a re-enabled user
    // returns with no roles. Restore only those rows — individually
    // admin-revoked roles carry a different (admin-supplied) reason and stay off.
    let reactivatedRoleCount = 0;
    if (updateUserDto.status === 'active') {
      reactivatedRoleCount = await this.reactivateCascadedRoles(
        client,
        context,
        userId
      );
    }
    if (updateUserDto.status === 'inactive' || updateUserDto.status === 'suspended') {
      await this.revokeAccess(user, `user_${updateUserDto.status}`, context);
    }

    this.logger.log(`User updated: ${userId}`);

    // Publish user updated event (non-blocking)
    const updatedFields = Object.keys(updateUserDto).filter(k => updateUserDto[k as keyof UpdateUserDto] !== undefined);
    this.eventsService.publishUserUpdated(
      context.tenantId,
      userId,
      user.email,
      updatedFields
    ).catch(err => this.logger.error('Failed to publish UserUpdated event', err));

    // Audit log
    this.auditLogger.logUserUpdated(
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email },
      userId,
      user.email,
      updatedFields
    );

    // Layer 4.5 — UserUpdated + (if status went inactive/suspended) UserDisabled.
    this.analytics.emitUserUpdated({
      tenantId: context.tenantId,
      userId,
      rawRole: user.globalRole,
      metadata: {
        updatedFields,
        updatedBy: context.userId,
        // S2 — reactivation signal + restored-role count (Layer 4.5).
        ...(reactivatedRoleCount > 0
          ? { reactivated: true, reactivatedRoleCount }
          : {}),
      },
    });
    if (
      updateUserDto.status === 'inactive' ||
      updateUserDto.status === 'suspended'
    ) {
      this.analytics.emitUserDisabled({
        tenantId: context.tenantId,
        userId,
        rawRole: user.globalRole,
        metadata: { reason: updateUserDto.status, disabledBy: context.userId },
      });
    }

    await this.peopleAudit.record(context, {
      action: updateUserDto.status && updateUserDto.status !== user.status
        ? updateUserDto.status === 'active' ? 'USER_ENABLED' : 'USER_DISABLED'
        : 'USER_UPDATED',
      ...userAuditTarget(userId),
      before: userAuditSnapshot(user),
      after: {
        ...userAuditSnapshot(updatedUser),
        fieldsChanged: (['firstName', 'lastName'] as const).filter((f) => updatedUser[f] !== user[f]),
      },
    });
    return this.toUserResponse(updatedUser);
  }

  /**
   * Reactivate the role assignments that a user-level deactivation cascaded
   * off — rows flipped to isActive:false with deactivationReason
   * 'User deactivated' by deleteUser(). Individually admin-revoked roles carry
   * the admin's own reason and are intentionally left inactive. Returns the
   * number of roles restored. Best-effort: a failure logs and returns 0 rather
   * than failing the reactivation (mirrors deleteUser's cascade).
   */
  private async reactivateCascadedRoles(
    client: DynamoDBDocumentClient,
    context: RequestContext,
    userId: string
  ): Promise<number> {
    try {
      const rolesResult = await this.dynamoDBClient.query<RoleAssignment>(
        client,
        context.tenantId,
        `USER#${userId}#ROLE#`,
        'isActive = :isActive AND deactivationReason = :reason',
        { ':isActive': false, ':reason': USER_DEACTIVATED_REASON }
      );

      const now = new Date().toISOString();
      for (const role of rolesResult.items) {
        const reactivated = await this.dynamoDBClient.updateItem<RoleAssignment>(
          client,
          context.tenantId,
          EntityKeyBuilder.roleAssignment(userId, role.schoolId),
          'SET isActive = :isActive, reactivatedAt = :reactivatedAt, ' +
            'reactivatedFrom = :reactivatedFrom, deactivatedAt = :nullVal, ' +
            'deactivatedBy = :nullVal, deactivationReason = :nullVal, ' +
            'updatedAt = :updatedAt, updatedBy = :updatedBy ADD version :inc',
          {
            ':inc': 1,
            ':isActive': true,
            ':reactivatedAt': now,
            ':reactivatedFrom': role.role,
            ':nullVal': null,
            ':updatedAt': now,
            ':updatedBy': context.userId,
          }
        );
        await this.peopleAudit.record(context, {
          action: 'ROLE_REACTIVATED',
          ...roleAuditTarget(userId, role.schoolId),
          before: roleAuditSnapshot(role),
          after: roleAuditSnapshot(reactivated),
          reason: 'user reactivated',
        });
      }

      if (rolesResult.items.length > 0) {
        this.logger.log(
          `Cascaded reactivation: ${rolesResult.items.length} role(s) for user ${userId}`
        );
      }
      return rolesResult.items.length;
    } catch (err) {
      this.logger.error(
        `Failed to cascade role reactivation for user ${userId}`,
        err
      );
      return 0;
    }
  }

  /**
   * Delete user (soft delete - disable in Cognito)
   */
  async deleteUser(
    userId: string,
    context: RequestContext
  ): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const user = await this.dynamoDBClient.getItem<User>(
      client,
      context.tenantId,
      EntityKeyBuilder.user(userId)
    );

    if (!user) {
      throw new NotFoundException('User not found');
    }
    await this.assertAdminRemains(client, context, user);

    // Disable in Cognito
    await this.cognitoClient.send(new AdminDisableUserCommand({
      UserPoolId: this.userPoolId,
      Username: user.cognitoUsername,
    }));

    // Cascade: deactivate all active role assignments for this user
    try {
      const rolesResult = await this.dynamoDBClient.query<RoleAssignment>(
        client,
        context.tenantId,
        `USER#${userId}#ROLE#`,
        'isActive = :isActive',
        { ':isActive': true }
      );

      const now = new Date().toISOString();
      for (const role of rolesResult.items) {
        const deactivated = await this.dynamoDBClient.updateItem<RoleAssignment>(
          client,
          context.tenantId,
          EntityKeyBuilder.roleAssignment(userId, role.schoolId),
          'SET isActive = :isActive, deactivatedAt = :deactivatedAt, deactivatedBy = :deactivatedBy, deactivationReason = :reason, updatedAt = :updatedAt ADD version :inc',
          {
            ':inc': 1,
            ':isActive': false,
            ':deactivatedAt': now,
            ':deactivatedBy': context.userId,
            ':reason': USER_DEACTIVATED_REASON,
            ':updatedAt': now,
          }
        );
        await this.peopleAudit.record(context, {
          action: 'ROLE_DEACTIVATED',
          ...roleAuditTarget(userId, role.schoolId),
          before: roleAuditSnapshot(role),
          after: roleAuditSnapshot(deactivated),
          reason: USER_DEACTIVATED_REASON,
        });
      }

      if (rolesResult.items.length > 0) {
        this.logger.log(`Cascaded deactivation: ${rolesResult.items.length} role(s) for user ${userId}`);
      }
    } catch (err) {
      this.logger.error(`Failed to cascade role deactivation for user ${userId}`, err);
    }

    // Update status in DynamoDB
    const deactivatedUser = await this.dynamoDBClient.updateItem<User>(
      client,
      context.tenantId,
      EntityKeyBuilder.user(userId),
      'SET #status = :status, updatedAt = :updatedAt, updatedBy = :updatedBy',
      {
        ':status': 'inactive',
        ':updatedAt': new Date().toISOString(),
        ':updatedBy': context.userId,
      },
      undefined,
      { '#status': 'status' }
    );

    await this.revokeAccess(user, 'user_deleted', context);
    this.logger.log(`User deleted (disabled): ${userId}`);
    await this.peopleAudit.record(context, {
      action: 'USER_DEACTIVATED',
      ...userAuditTarget(userId),
      before: userAuditSnapshot(user),
      after: userAuditSnapshot(deactivatedUser),
    });

    // Publish user deleted event (non-blocking)
    this.eventsService.publishUserDeleted(
      context.tenantId,
      userId,
      user.email
    ).catch(err => this.logger.error('Failed to publish UserDeleted event', err));

    // Audit log
    this.auditLogger.logUserDeleted(
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email },
      userId,
      user.email
    );

    // Layer 4.5 — UserDisabled (soft delete = Cognito disable + status flip).
    this.analytics.emitUserDisabled({
      tenantId: context.tenantId,
      userId,
      rawRole: user.globalRole,
      metadata: { reason: 'delete', disabledBy: context.userId },
    });
  }

  /**
   * Permanently purge an unused (never-signed-in, unlinked, disabled/pending)
   * user account from Cognito and DynamoDB so stale test/expired invites do
   * not clutter People & Access.
   */
  async purgeUser(userId: string, context: RequestContext): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const user = await this.dynamoDBClient.getItem<User>(client, context.tenantId, EntityKeyBuilder.user(userId), true);
    if (!user) throw new NotFoundException('User not found');
    await this.assertAdminRemains(client, context, user);

    if (user.lastLoginAt) {
      throw new ConflictException({
        code: 'USER_ALREADY_SIGNED_IN',
        message: 'Cannot permanently remove a user who has already signed in; disable them instead',
      });
    }
    if (user.status === 'active') {
      throw new ConflictException({
        code: 'USER_ACTIVE',
        message: 'Disable this user account before permanently removing it',
      });
    }
    const table = this.dynamoDBClient.getTableName();
    const linkedToStaff = () => new ConflictException({
      code: 'USER_LINKED_TO_STAFF',
      message: 'Unlink or rebind this user from their staff record before removing it',
    });
    if (user.staffId) throw linkedToStaff();
    const namedBy = await this.dynamoDBClient.firstMatch(client, context.tenantId, 'STAFF#', {
      filterExpression: 'entityType = :entityType AND userId = :userId',
      expressionAttributeValues: { ':entityType': 'STAFF', ':userId': userId },
    });
    if (namedBy) throw linkedToStaff();

    const childRows = await queryEveryPage<{ entityKey: string; role?: string; roles?: string[]; grants?: Array<{ role: string }> }>(
      this.dynamoDBClient, client, context.tenantId, `USER#${userId}#`, undefined, undefined, 500, true,
    );
    // A student record and guardian links point at a portal login; removing it would leave them dangling.
    const portal = childRows.some((r) =>
      [r.role, ...(r.roles ?? []), ...(r.grants ?? []).map((g) => g.role)].some((role) => role === 'Parent' || role === 'Student'));
    if (user.studentLoginFor || portal) {
      throw new ConflictException({
        code: 'USER_HAS_PORTAL_ACCESS',
        message: 'This login gives parent or student access; disable it instead',
      });
    }
    // One transaction with the USER row and the audit row; an unused login is far below this.
    if (childRows.length > 98) {
      throw new ConflictException({ code: 'USER_HAS_HISTORY', message: 'This account has records; disable it instead' });
    }

    await this.deleteUnusedCognitoUser(user, context.tenantId);

    const version = versionCondition(user.version, 'p');
    await this.dynamoDBClient.transactWrite(client, [
      {
        Delete: {
          TableName: table,
          Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.user(userId) },
          ConditionExpression: `attribute_not_exists(lastLoginAt) AND attribute_not_exists(staffId) AND ${version.ConditionExpression}`,
          ExpressionAttributeNames: version.ExpressionAttributeNames,
          ExpressionAttributeValues: version.ExpressionAttributeValues,
        },
      },
      ...childRows.map((row) => ({ Delete: { TableName: table, Key: { tenantId: context.tenantId, entityKey: row.entityKey } } })),
      {
        Put: {
          TableName: table,
          Item: peopleAuditRow(context, {
            action: 'USER_PURGED',
            ...userAuditTarget(userId),
            before: userAuditSnapshot(user),
            reason: 'User purged (unused account)',
          }),
        },
      },
    ]).catch((err: unknown) => {
      if ((err as { name?: string }).name !== 'TransactionCanceledException') throw err;
      throw new ConflictException({ code: 'USER_CHANGED', message: 'The account changed while it was being removed; try again' });
    });
    this.logger.log(`User purged (unused): ${userId}`);
  }

  /**
   * The Cognito user is deleted only when it is this row's own (the pool is
   * shared and the username is an email) and nobody has set a password. It is
   * disabled first, so a first sign-in cannot land in between.
   */
  private async deleteUnusedCognitoUser(user: User, tenantId: string): Promise<void> {
    const target = { UserPoolId: this.userPoolId, Username: user.cognitoUsername };
    const read = async () => {
      try {
        return await this.cognitoClient.send(new AdminGetUserCommand(target));
      } catch (err: unknown) {
        if ((err as { name?: string }).name === 'UserNotFoundException') return undefined;
        throw err;
      }
    };
    const signedIn = () => new ConflictException({
      code: 'USER_ALREADY_SIGNED_IN',
      message: 'Cannot permanently remove a user who has already signed in; disable them instead',
    });
    const account = await read();
    if (!account) return;
    const attr = (name: string) => account.UserAttributes?.find((a) => a.Name === name)?.Value;
    if (attr('sub') !== (user.cognitoSub ?? user.userId) || attr('custom:tenantId') !== tenantId) {
      throw new ConflictException({ code: 'USER_LOGIN_MISMATCH', message: 'The sign-in account does not match this user; it was not removed' });
    }
    if (account.UserStatus !== 'FORCE_CHANGE_PASSWORD') throw signedIn();
    const wasEnabled = account.Enabled !== false;
    if (wasEnabled) await this.cognitoClient.send(new AdminDisableUserCommand(target));
    try {
      const now = await read();
      if (now && now.UserStatus !== 'FORCE_CHANGE_PASSWORD') throw signedIn();
      if (now) await this.cognitoClient.send(new AdminDeleteUserCommand(target));
    } catch (err: unknown) {
      if ((err as { name?: string }).name === 'UserNotFoundException') return;
      if (wasEnabled) await this.cognitoClient.send(new AdminEnableUserCommand(target));
      throw err;
    }
  }

  /** A login taken off a staff record loses its staff roles and its sessions; parent and student access stay. */
  async endUnlinkedStaffLoginAccess(userId: string, context: RequestContext): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const user = await this.dynamoDBClient.getItem<User>(client, context.tenantId, EntityKeyBuilder.user(userId), true);
    // Linked again since: its access now follows that record.
    if (user?.staffId) return;
    await this.roleSyncService.endStaffRolesForUser(userId, 'staff_login_unlinked', context);
    if (user) await this.authService.invalidateAllUserSessions(context.tenantId, userId, user.cognitoUsername, 'staff_login_unlinked');
  }

  /** A login taken off a staff record signs in again, so its token carries no old access. */
  async endSessionsAfterUnlink(user: Pick<User, 'userId' | 'cognitoUsername'>, context: RequestContext): Promise<void> {
    await this.authService.invalidateAllUserSessions(context.tenantId, user.userId, user.cognitoUsername, 'staff_login_unlinked');
  }

  /**
   * With `inviteRefusesStaffEmail` on, an invite does not make a second record
   * for someone employed here: their staff record gives them the login.
   */
  async assertNotUnjoinedStaffEmail(email: string, context: RequestContext): Promise<void> {
    if ((await flag('identity', 'inviteRefusesStaffEmail')) !== 'on') return;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    // GSI2's partition is not tenant-scoped, so the tenant is a filter.
    const staff = await this.dynamoDBClient.queryGSI<Staff>(
      client, 'GSI2', StaffKeyBuilder.emailLookup(normaliseEmail(email)), 'STAFF#', 'begins_with',
      'entityType = :entityType AND tenantId = :tenantId', { ':entityType': 'STAFF', ':tenantId': context.tenantId },
    );
    if (staff.items.some((s) => !s.userId && (s.employmentStatus === 'active' || s.employmentStatus === 'on_leave'))) {
      throw new ConflictException({
        code: 'EMAIL_IS_STAFF_RECORD',
        message: 'This email is on a staff record. Give that staff member a login from their staff page',
      });
    }
  }

  /**
   * Get user preferences
   */
  async getPreferences(
    userId: string,
    context: RequestContext
  ): Promise<UserPreferences> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const preferences = await this.dynamoDBClient.getItem<UserPreferences>(
      client,
      context.tenantId,
      EntityKeyBuilder.userPreferences(userId)
    );

    if (!preferences) {
      // Create default preferences if not exists
      const newPrefs = createDefaultPreferences(context.tenantId, userId, context.userId);
      await this.dynamoDBClient.putItem(client, newPrefs);
      return newPrefs;
    }

    // Normalize legacy flat notification format to nested
    const rawNotifications = preferences.notifications as any;
    if (rawNotifications && !rawNotifications.channels) {
      // Flat format detected — normalize to nested
      preferences.notifications = {
        channels: {
          email: {
            enabled: rawNotifications.email ?? true,
            digest: rawNotifications.digest ?? 'daily',
          },
          push: {
            enabled: rawNotifications.push ?? true,
          },
          sms: {
            enabled: rawNotifications.sms ?? false,
          },
        },
        categories: rawNotifications.categories ?? {
          announcements: true,
          attendance: true,
          grades: true,
          messages: true,
          calendar: true,
          billing: true,
          security: true,
        },
      };
    }

    return preferences;
  }

  /**
   * Update user preferences
   */
  async updatePreferences(
    userId: string,
    updatePreferencesDto: UpdatePreferencesDto,
    context: RequestContext
  ): Promise<UserPreferences> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const updates: string[] = [];
    const values: Record<string, any> = {};

    if (updatePreferencesDto.theme) {
      updates.push('theme = :theme');
      values[':theme'] = updatePreferencesDto.theme;
    }

    if (updatePreferencesDto.language) {
      updates.push('#language = :language');
      values[':language'] = updatePreferencesDto.language;
    }

    if (updatePreferencesDto.timezone) {
      updates.push('#timezone = :timezone');
      values[':timezone'] = updatePreferencesDto.timezone;
    }

    if (updatePreferencesDto.dateFormat) {
      updates.push('dateFormat = :dateFormat');
      values[':dateFormat'] = updatePreferencesDto.dateFormat;
    }

    if (updatePreferencesDto.timeFormat) {
      updates.push('timeFormat = :timeFormat');
      values[':timeFormat'] = updatePreferencesDto.timeFormat;
    }

    if (updatePreferencesDto.weekStartsOn) {
      updates.push('weekStartsOn = :weekStartsOn');
      values[':weekStartsOn'] = updatePreferencesDto.weekStartsOn;
    }

    if (updatePreferencesDto.notifications) {
      // Fetch existing preferences to merge with
      const existingPrefs = await this.getPreferences(userId, context);
      const existing = existingPrefs.notifications || {
        channels: { email: { enabled: true, digest: 'daily' }, push: { enabled: true }, sms: { enabled: false } },
        categories: { announcements: true, attendance: true, grades: true, messages: true, calendar: true, billing: true, security: true },
      };

      const raw = updatePreferencesDto.notifications as any;

      let normalizedNotifications: any;
      if (raw.channels) {
        // Already nested format — deep merge with existing
        normalizedNotifications = {
          channels: {
            email: { ...existing.channels?.email, ...raw.channels?.email },
            push: { ...existing.channels?.push, ...raw.channels?.push },
            sms: { ...existing.channels?.sms, ...raw.channels?.sms },
          },
          categories: { ...existing.categories, ...raw.categories },
        };
      } else {
        // Flat format — convert to nested, preserving existing categories
        normalizedNotifications = {
          channels: {
            email: {
              enabled: raw.email !== undefined ? raw.email : existing.channels?.email?.enabled ?? true,
              digest: raw.digest !== undefined ? raw.digest : existing.channels?.email?.digest ?? 'daily',
            },
            push: {
              enabled: raw.push !== undefined ? raw.push : existing.channels?.push?.enabled ?? true,
            },
            sms: {
              enabled: raw.sms !== undefined ? raw.sms : existing.channels?.sms?.enabled ?? false,
            },
          },
          categories: raw.categories ?? existing.categories ?? {
            announcements: true, attendance: true, grades: true,
            messages: true, calendar: true, billing: true, security: true,
          },
        };
      }

      // Ensure security category is always enabled
      if (normalizedNotifications.categories) {
        normalizedNotifications.categories.security = true;
      }

      updates.push('notifications = :notifications');
      values[':notifications'] = normalizedNotifications;
    }

    if (updatePreferencesDto.defaultSchoolId !== undefined) {
      updates.push('defaultSchoolId = :defaultSchoolId');
      values[':defaultSchoolId'] = updatePreferencesDto.defaultSchoolId;
    }

    if (updates.length === 0) {
      return this.getPreferences(userId, context);
    }

    // Ensure preferences exist before updating (creates default if missing)
    await this.getPreferences(userId, context);

    updates.push('updatedAt = :updatedAt', 'updatedBy = :updatedBy', '#version = if_not_exists(#version, :zero) + :inc');
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;
    values[':inc'] = 1;
    values[':zero'] = 0;

    // Build expression attribute names (timezone is a DynamoDB reserved keyword)
    const names: Record<string, string> = { '#version': 'version' };
    if (updatePreferencesDto.timezone) {
      names['#timezone'] = 'timezone';
    }
    if (updatePreferencesDto.language) {
      names['#language'] = 'language';
    }

    const updatedPrefs = await this.dynamoDBClient.updateItem<UserPreferences>(
      client,
      context.tenantId,
      EntityKeyBuilder.userPreferences(userId),
      `SET ${updates.join(', ')}`,
      values,
      undefined,
      names
    );

    return updatedPrefs;
  }

  /**
   * Adds the staff jobs recorded at each school (Ed-Fi
   * StaffEducationOrganizationAssignmentAssociation), so the app can tell a
   * librarian from other Staff. For the signed-in person's own answer only; no
   * permission check reads it.
   */
  async withStaffKinds(
    assignments: SchoolAssignmentDto[],
    staffId: string,
    context: RequestContext,
  ): Promise<SchoolAssignmentDto[]> {
    try {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      const rows = await queryEveryPage<StaffAssignment>(
        this.dynamoDBClient,
        client,
        context.tenantId,
        `STAFF#${staffId}#ASSIGN#`,
        'assignmentStatus = :active',
        { ':active': 'active' },
      );
      return assignments.map((assignment) => {
        const kinds = [...new Set(rows.filter((row) => row.schoolId === assignment.schoolId).map((row) => row.role))].sort();
        return kinds.length > 0 ? { ...assignment, staffKinds: kinds } : assignment;
      });
    } catch (error) {
      this.logger.warn(`Staff jobs not read for ${staffId}: ${(error as Error).message}`);
      return assignments;
    }
  }

  /**
   * Get user's school assignments with school names
   * Returns role assignments in the format expected by frontend Shell context
   * Question: Instead of returning role assignments in the client app expected format,
   * it should rather focus on the return type that is correct, aligns with rest of the 
   * api response structure for maintainabilty and scalabilit?
   */
  async getUserAssignments(
    userId: string,
    context: RequestContext,
    opts: { workableSchoolsOnly?: boolean } = {},
  ): Promise<SchoolAssignmentDto[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const rolesResult = await this.dynamoDBClient.query<RoleAssignment>(
      client,
      context.tenantId,
      `USER#${userId}#ROLE#`,
      'isActive = :isActive',
      { ':isActive': true }
    );

    if (rolesResult.items.length === 0) {
      return [];
    }

    const schools = await Promise.all(
      rolesResult.items.map((role) =>
        this.dynamoDBClient.getItem<School>(client, context.tenantId, EntityKeyBuilder.school(role.schoolId)),
      ),
    );

    const assignments: SchoolAssignmentDto[] = [];
    rolesResult.items.forEach((role, i) => {
      const school = schools[i];
      if (opts.workableSchoolsOnly && school?.status && RETIRED_SCHOOL_STATUSES.has(school.status)) return;
      assignments.push({
        schoolId: role.schoolId,
        schoolName: school?.name || role.schoolId,
        role: role.role,
        roles: effectiveSchoolRoles(role),
        ...(school?.status ? { schoolStatus: school.status } : {}),
      });
    });

    return assignments;
  }

  /** #1628 R4B-1: the tenant's display name and archetype, readable by every member. */
  async getTenantIdentity(context: RequestContext): Promise<{ tenantName?: string; archetype?: string }> {
    try {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      const tenant = await this.dynamoDBClient.getItem<Tenant>(client, context.tenantId, EntityKeyBuilder.tenantMetadata());
      return {
        ...(tenant?.name ? { tenantName: tenant.name } : {}),
        ...(tenant?.archetype ? { archetype: tenant.archetype } : {}),
      };
    } catch (err) {
      this.logger.warn(`getTenantIdentity: tenant metadata read failed: ${(err as Error).message}`);
      return {};
    }
  }

  /**
   * Search and filter users
   * Two query paths:
   * 1. Table query (no schoolId) — PK scan with FilterExpression
   * 2. GSI3 query (with schoolId) — school-user index → batchGet user details
   */
  async searchUsers(
    context: RequestContext,
    filters: {
      search?: string;
      status?: string;
      globalRole?: string;
      schoolId?: string;
      role?: string;
      accountStatus?: AccountStatus;
    },
    limit: number = 50,
    lastEvaluatedKey?: string
  ): Promise<PaginatedResult<UserResponseDto>> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Path 2: GSI3 query when schoolId is provided — every page, and a role
    // matches any role the row holds (CORE-8.B09), not only its primary one.
    if (filters.schoolId) {
      const gsi3pk = GSIKeyBuilder.schoolUsers(context.tenantId, filters.schoolId);
      const roleRows: RoleAssignment[] = [];
      let startKey: Record<string, unknown> | undefined;
      do {
        const page = await this.dynamoDBClient.queryGSI<RoleAssignment>(
          client, 'GSI3', gsi3pk, 'ROLE#', 'begins_with', 'isActive = :isActive', { ':isActive': true }, undefined, undefined, startKey,
        );
        roleRows.push(...page.items);
        startKey = decodeKey(page.lastEvaluatedKey);
      } while (startKey);

      // Get unique user IDs from role assignments
      const userIds = [...new Set(roleRows
        .filter(r => !filters.role || effectiveSchoolRoles(r).includes(filters.role as SchoolRole))
        .map(r => r.userId))];

      // Batch fetch user details
      const users: User[] = [];
      for (const uid of userIds) {
        const user = await this.dynamoDBClient.getItem<User>(
          client,
          context.tenantId,
          EntityKeyBuilder.user(uid)
        );
        if (user) users.push(user);
      }

      // Apply remaining filters (search, status, globalRole)
      let filtered = users;
      if (filters.status) {
        filtered = filtered.filter(u => u.status === filters.status);
      }
      if (filters.globalRole) {
        filtered = filtered.filter(u => u.globalRole === filters.globalRole);
      }
      const schoolTerm = searchTerm(filters.search);
      if (schoolTerm) {
        filtered = filtered.filter(u => userMatchesSearch(u, schoolTerm));
      }
      if (filters.accountStatus) {
        filtered = filtered.filter(u => accountStatusOf(u) === filters.accountStatus);
      }

      const offset = decodeOffset(lastEvaluatedKey, 'offset');
      const next = offset + clampLimit(limit);
      const hasMore = next < filtered.length;
      return {
        items: filtered.slice(offset, next).map(u => this.toUserResponse(u)),
        lastEvaluatedKey: hasMore ? encodeKey({ offset: next }) : undefined,
        hasMore,
      };
    }

    // Path 1: Table query with FilterExpression
    const filterParts: string[] = ['entityType = :type'];
    const values: Record<string, any> = { ':type': 'USER' };
    const names: Record<string, string> = {};

    if (filters.status) {
      filterParts.push('#status = :status');
      values[':status'] = filters.status;
      names['#status'] = 'status';
    }

    if (filters.globalRole) {
      filterParts.push('globalRole = :globalRole');
      values[':globalRole'] = filters.globalRole;
    }

    return this.fillUsersPage(
      context, client, filterParts.join(' AND '), values,
      Object.keys(names).length > 0 ? names : undefined,
      filters.search, limit, lastEvaluatedKey, filters.accountStatus,
    );
  }

  /**
   * CORE-8.B09 (UX-07, UX-09) — `GET /users`: every filter applied on the
   * server (account status included), the cursor of the page, and each user
   * with their live roles per school and their account status.
   */
  async listUsersPage(query: UserListQueryDto, context: RequestContext): Promise<UserListPageDto> {
    const { limit, cursor, ...filters } = query;
    const filtered = Object.values(filters).some((v) => v !== undefined);
    const page = filtered
      ? await this.searchUsers(context, filters, limit, cursor)
      : await this.listUsers(context, limit, cursor);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const roles = await this.schoolRolesOf(client, context.tenantId, page.items.map((u) => u.userId));
    return {
      items: page.items.map((u) => ({ ...u, accountStatus: u.accountStatus ?? 'invited', schoolRoles: roles.get(u.userId) ?? [] })),
      lastEvaluatedKey: page.lastEvaluatedKey,
      hasMore: page.hasMore,
      ...(page.partial ? { partial: true } : {}),
    };
  }

  /** Presence heartbeat for the caller (see recordPresence). */
  async recordPresence(userId: string, context: RequestContext): Promise<{ lastSeenAt: string; recorded: boolean }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    return recordPresence(this.dynamoDBClient, client, context.tenantId, userId);
  }

  /** The caller's own "show when I'm online" switch (hidden = true hides them from colleagues). */
  async setPresenceHidden(userId: string, hidden: boolean, context: RequestContext): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    await setPresenceHidden(this.dynamoDBClient, client, context.tenantId, userId, hidden);
  }

  /**
   * `GET /users/summary?view=presence`: when each person the caller may see was last seen.
   * TenantAdmin sees every user. Everyone else sees only what visibleUsers allows
   * (a leader: the whole school; other staff: colleagues; parents and students: no one).
   * While acadCoarseActivity is on, every item also carries `activityBand`, and
   * a caller who asks for their own id gets their own row with its exact time.
   */
  async presence(context: RequestContext, isAdmin: boolean, userIds?: readonly string[]): Promise<{ items: PresenceItem[] }> {
    const requested = userIds ? new Set(userIds) : undefined;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const coarseActivity = await academicFlagOn('acadCoarseActivity', context.tenantId);
    const timeZone = coarseActivity ? await this.tenantTimeZone(client, context.tenantId) : undefined;
    const selfAsked = coarseActivity && !!requested?.has(context.userId);
    const mineBySchool = new Map<string, string[]>();
    let portalOnly = false;
    if (!isAdmin) {
      const mine = (await this.schoolRolesOf(client, context.tenantId, [context.userId])).get(context.userId) ?? [];
      for (const m of mine) mineBySchool.set(m.schoolId, m.roles);
      portalOnly = ![...mineBySchool.values()].some((roles) => roles.some((r) => r !== 'Parent' && r !== 'Student'));
      if (portalOnly && !selfAsked) return { items: [] };
    }
    const members: SchoolMember[] = [];
    if (!isAdmin && !portalOnly) {
      for (const schoolId of mineBySchool.keys()) {
        let startKey: Record<string, unknown> | undefined;
        do {
          const page = await this.dynamoDBClient.queryGSI<RoleAssignment>(
            client, 'GSI3', GSIKeyBuilder.schoolUsers(context.tenantId, schoolId), 'ROLE#', 'begins_with', 'isActive = :isActive', { ':isActive': true }, undefined, undefined, startKey,
          );
          for (const r of page.items) {
            if (!r.expiresAt || Date.parse(r.expiresAt) > Date.now()) members.push({ userId: r.userId, schoolId, roles: effectiveSchoolRoles(r) });
          }
          startKey = decodeKey(page.lastEvaluatedKey);
        } while (startKey);
      }
    }
    const users: User[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.dynamoDBClient.query<User>(client, context.tenantId, 'USER#', 'entityType = :type', { ':type': 'USER' }, undefined, undefined, startKey);
      users.push(...page.items);
      startKey = decodeKey(page.lastEvaluatedKey);
    } while (startKey);
    const hidden = new Set(users.filter((u) => u.presenceHidden).map((u) => u.userId));
    const visible = isAdmin ? null : visibleUsers(context.userId, mineBySchool, members, hidden, requested);
    const now = Date.now();
    return {
      items: users
        .filter((u) => (selfAsked && u.userId === context.userId)
          || (visible ? visible.has(u.userId) : u.userId !== context.userId && (!requested || requested.has(u.userId))))
        .map((u) => {
          const coarse = u.userId !== context.userId && visible?.get(u.userId) === 'coarse';
          return {
            userId: u.userId,
            ...(!coarse && u.lastSeenAt && { lastSeenAt: u.lastSeenAt }),
            band: presenceBand(u.lastSeenAt, now),
            ...(coarse && { coarse: true }),
            ...(coarseActivity && { activityBand: activityBand(u.lastSeenAt, now, timeZone) }),
          };
        }),
    };
  }

  /** The tenant's timezone from the workspace regional settings; undefined (UTC) when it cannot be read. */
  private async tenantTimeZone(client: DynamoDBDocumentClient, tenantId: string): Promise<string | undefined> {
    try {
      const settings = await this.dynamoDBClient.getItem<WorkspaceSettings>(client, tenantId, EntityKeyBuilder.workspaceSettings());
      return settings?.regional?.defaultTimezone;
    } catch {
      return undefined;
    }
  }

  /**
   * #1551 — `GET /users/summary`: the users the unfiltered `GET /users` lists,
   * every page, counted by the account status its `accountStatus` filter
   * matches (the USER row alone, as the list reads it).
   */
  async summary(context: RequestContext): Promise<UserSummaryDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const counts: UserSummaryDto = { total: 0, invited: 0, expired: 0, active: 0, disabled: 0 };
    const now = new Date();
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.dynamoDBClient.query<User>(client, context.tenantId, 'USER#', 'entityType = :type', { ':type': 'USER' }, undefined, undefined, startKey);
      for (const user of page.items) {
        counts.total += 1;
        counts[accountStatusOf(user, {}, now)] += 1;
      }
      startKey = decodeKey(page.lastEvaluatedKey);
    } while (startKey);
    return counts;
  }

  /** Each user's live, unexpired roles per school; ten users read at a time. */
  private async schoolRolesOf(client: DynamoDBDocumentClient, tenantId: string, userIds: string[]): Promise<Map<string, UserSchoolRolesDto[]>> {
    const out = new Map<string, UserSchoolRolesDto[]>();
    const now = Date.now();
    for (let i = 0; i < userIds.length; i += 10) {
      await Promise.all(userIds.slice(i, i + 10).map(async (userId) => {
        const rows: RoleAssignment[] = [];
        let startKey: Record<string, unknown> | undefined;
        do {
          const page = await this.dynamoDBClient.query<RoleAssignment>(
            client, tenantId, `USER#${userId}#ROLE#`, 'isActive = :isActive', { ':isActive': true }, undefined, 100, startKey,
          );
          rows.push(...page.items);
          startKey = decodeKey(page.lastEvaluatedKey);
        } while (startKey);
        out.set(userId, rows
          .filter((r) => !r.expiresAt || Date.parse(r.expiresAt) > now)
          .map((r) => ({ schoolId: r.schoolId, roles: effectiveSchoolRoles(r) })));
      }));
    }
    return out;
  }

  /**
   * One page of the tenant's users passing `filterExpression` and matching
   * `search` (when given). Role and preference rows share the USER# prefix,
   * and DynamoDB's contains() is case-sensitive, so the term is matched in
   * memory and reads go on past Limit until the page fills, resuming after
   * the last user returned.
   */
  private async fillUsersPage(
    context: RequestContext,
    client: Awaited<ReturnType<DynamoDBClientService['getClient']>>,
    filterExpression: string,
    values: Record<string, any>,
    names: Record<string, string> | undefined,
    search: string | undefined,
    limit: number,
    cursor: string | undefined,
    accountStatus?: AccountStatus,
  ): Promise<PaginatedResult<UserResponseDto>> {
    const term = searchTerm(search);
    const page = await queryMatches<User>({
      read: async (startKey, pageSize) => {
        const r = await this.dynamoDBClient.query<User>(
          client, context.tenantId, 'USER#', filterExpression, values, names, pageSize, startKey,
        );
        return { items: r.items, lastEvaluatedKey: decodeKey(r.lastEvaluatedKey) };
      },
      keyOf: tableItemKey,
      match: (u) => (!term || userMatchesSearch(u, term)) && (!accountStatus || accountStatusOf(u) === accountStatus),
      limit,
      startKey: decodeKey(cursor, { expected: { tenantId: context.tenantId }, keys: TABLE_KEY_NAMES }),
      pageSize: term || accountStatus ? QUERY_PAGE_SIZE : Math.max(clampLimit(limit), UNSEARCHED_READ_PAGE_SIZE),
    });
    return {
      items: page.items.map(u => this.toUserResponse(u)),
      lastEvaluatedKey: encodeKey(page.lastEvaluatedKey),
      hasMore: page.hasMore,
      partial: page.partial,
    };
  }

  /**
   * Change a user's global role (promote/demote)
   * Cognito-first: update Cognito before DynamoDB to prevent inconsistent state.
   */
  async changeGlobalRole(
    targetUserId: string,
    newRole: GlobalRole,
    context: RequestContext
  ): Promise<{ userId: string; previousRole: GlobalRole; newRole: GlobalRole; sessionsRevoked: number }> {
    // 1. Self-demote prevention
    if (context.userId === targetUserId) {
      throw new ConflictException('Cannot change your own global role');
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // 2. Get target user
    const user = await this.dynamoDBClient.getItem<User>(
      client,
      context.tenantId,
      EntityKeyBuilder.user(targetUserId)
    );

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // 3. A disabled login keeps its role, so it can be lowered but never raised.
    // Nothing here enables it.
    if (newRole !== 'TenantUser' && accountStatusOf(user, await this.cognitoState(user)) === 'disabled') {
      throw new BadRequestException('Cannot raise the role of a disabled user');
    }

    const previousRole = user.globalRole as GlobalRole;

    // 4. Validate: not already same role
    if (previousRole === newRole) {
      throw new ConflictException(`User already has role ${newRole}`);
    }

    // 5. Demoting a TenantAdmin needs another active one to remain (CORE-8.B05).
    if (previousRole === 'TenantAdmin' && newRole === 'TenantUser') {
      await this.assertAdminRemains(client, context, user);
    }

    // 6. Update Cognito first (if fails, abort before DynamoDB)
    try {
      await this.cognitoClient.send(new AdminUpdateUserAttributesCommand({
        UserPoolId: this.userPoolId,
        Username: user.cognitoUsername,
        UserAttributes: [
          { Name: 'custom:userRole', Value: newRole },
        ],
      }));
    } catch (error: any) {
      this.logger.error(`Failed to update Cognito role for ${targetUserId}: ${error.message}`);
      throw new InternalServerErrorException('Failed to update role in identity provider');
    }

    // 7. Update DynamoDB globalRole
    const now = new Date().toISOString();
    const guard = await versionGuardIfOn('identity', user);
    await this.dynamoDBClient.updateItem(
      client,
      context.tenantId,
      EntityKeyBuilder.user(targetUserId),
      'SET globalRole = :newRole, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = #version + :inc',
      {
        ':newRole': newRole,
        ':updatedAt': now,
        ':updatedBy': context.userId,
        ':inc': 1,
        ...guard?.values,
      },
      withGuard(undefined, guard),
      { '#version': 'version' }
    ).catch((err: unknown) => versionConflictOr(err, guard));

    // 8. Invalidate all sessions (forces re-authentication with new role in JWT)
    const { revokedCount } = await this.authService.invalidateAllUserSessions(
      context.tenantId,
      targetUserId,
      user.cognitoUsername,
      `Global role changed from ${previousRole} to ${newRole} by ${context.userId}`
    );

    // 9. Publish GlobalRoleChanged event (non-blocking)
    this.eventsService.publishGlobalRoleChanged(
      context.tenantId,
      targetUserId,
      user.email,
      previousRole,
      newRole,
      context.userId
    ).catch(err => this.logger.error('Failed to publish GlobalRoleChanged event', err));

    // 10. Audit log
    this.auditLogger.logUserUpdated(
      { tenantId: context.tenantId, userId: context.userId, userEmail: context.email },
      targetUserId,
      user.email,
      ['globalRole']
    );
    await this.peopleAudit.record(context, {
      action: 'USER_GLOBAL_ROLE_CHANGED',
      ...userAuditTarget(targetUserId),
      before: userAuditSnapshot(user),
      after: userAuditSnapshot({ ...user, globalRole: newRole }),
      reason: `${revokedCount} session(s) revoked`,
    });

    this.logger.log(
      `Global role changed: ${user.userId} ${previousRole} → ${newRole} by ${context.userId} (${revokedCount} sessions revoked)`
    );

    return {
      userId: targetUserId,
      previousRole,
      newRole,
      sessionsRevoked: revokedCount,
    };
  }

  /**
   * Create a parent account with 'Parent' school role.
   *
   * Flow:
   * 1. Create user via standard createUser (globalRole=TenantUser), or reuse
   *    the account that already has this email
   * 2. Assign 'Parent' SchoolRole at the specified school
   * 3. Publish UserCreated. Nothing consumes it to link the guardian: the
   *    caller links the returned userId (academics `linkGuardianToUser`, or
   *    the provisioning worker, CORE-5.B08).
   *
   * CORE-5.B12 (GP-11, GP-05) — the response says what happened (`reused`,
   * `inviteSent`), and a role write that fails is an error, not a 200 for an
   * account the parent cannot use. A retry is safe: the account is reused and
   * the role write is idempotent.
   */
  async createParentAccount(
    dto: CreateParentAccountDto,
    context: RequestContext,
  ): Promise<ParentAccountResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const schoolIds = await tenantSchoolIds(this.dynamoDBClient, client, context.tenantId);
    const { block, studentGuardians } = await this.contactMarks.contactBlock(context.tenantId, schoolIds, dto.studentId);
    const refuseMarked = (marked: boolean) => {
      if (marked) {
        this.logger.warn({ action: 'parent_account.withheld', reason: 'CONTACT_RESTRICTED', schoolId: dto.schoolId, studentId: dto.studentId });
        throw contactRestricted();
      }
    };
    // The named entry is checked as it is on record: the request may carry no email or number, or other ones.
    refuseMarked(block.person(dto) || studentGuardians.some((g) => !!dto.guardianId && g.guardianId === dto.guardianId && block.person(g)));

    // 1. Create the user account (or look up existing)
    let userResponse: UserResponseDto;
    let reused = false;

    try {
      userResponse = await this.createUser(
        {
          email: dto.email,
          firstName: dto.firstName,
          lastName: dto.lastName,
          phone: dto.phone,
          temporaryPassword: dto.temporaryPassword,
          globalRole: 'TenantUser',
        },
        context,
      );
    } catch (error: any) {
      if (error instanceof ConflictException) {
        // User already exists — look up and assign Parent role
        this.logger.log(
          `Parent account already exists for ${maskEmail(dto.email)} — assigning Parent role`,
        );
        const existingUser = await this.findUserByEmail(dto.email, context);
        if (!existingUser) {
          throw emailInUse();
        }
        const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
        if (await isStudentOnlyLogin(this.dynamoDBClient, client, context.tenantId, existingUser)) {
          this.logger.warn({ action: 'parent_account.refused', reason: 'STUDENT_LOGIN', schoolId: dto.schoolId, studentId: dto.studentId });
          throw emailIsStudentLogin();
        }
        userResponse = this.toUserResponse(existingUser);
        reused = true;
      } else {
        throw error;
      }
    }

    refuseMarked(block.login(userResponse.userId));

    // 2. Assign 'Parent' role at the school (idempotent)
    try {
      await this.roleSyncService.assignSchoolRole(
        userResponse.userId,
        dto.schoolId,
        'Parent',
        context,
        dto.studentId,
      );
      this.logger.log(`Parent role assigned: ${userResponse.userId} at school ${dto.schoolId}`);
    } catch (error: any) {
      this.logger.error(`Failed to assign Parent role for user ${userResponse.userId}: ${error.message}`, error.stack);
      throw new InternalServerErrorException({
        code: 'PARENT_ROLE_WRITE_FAILED',
        message: 'The parent account exists but its Parent role could not be saved; retry to finish',
      });
    }

    // 3. Publish event so Academics service can link guardian.userId
    this.eventsService.publishUserCreated(
      context.tenantId,
      userResponse.userId,
      userResponse.email,
      'TenantUser',
    ).catch(err => this.logger.error('Failed to publish UserCreated event for a parent account', err));

    return {
      ...userResponse,
      schoolId: dto.schoolId,
      studentId: dto.studentId,
      schoolRole: 'Parent' as const,
      reused,
      inviteSent: !reused,
    };
  }

  /**
   * Create a student portal account with 'Student' school role.
   *
   * An email that already has an account is accepted only when that account is
   * this student's own login (a retry, or their login at another school).
   * A parent's, a teacher's or another student's account is refused unchanged.
   */
  async createStudentAccount(
    dto: CreateStudentAccountDto,
    context: RequestContext,
  ): Promise<StudentAccountResponseDto> {
    let userResponse: UserResponseDto;

    try {
      userResponse = await this.createUser(
        {
          email: dto.email,
          firstName: dto.firstName,
          lastName: dto.lastName,
          globalRole: 'TenantUser',
          temporaryPassword: dto.temporaryPassword,
        },
        context,
        { studentLoginFor: dto.studentId },
      );
    } catch (error: any) {
      if (!(error instanceof ConflictException)) throw error;
      const existingUser = await this.findUserByEmail(dto.email, context);
      if (!existingUser || !(await this.isLoginOfStudent(existingUser, dto.studentId, context))) {
        this.logger.warn({ action: 'student_account.refused', reason: 'EMAIL_IN_USE', schoolId: dto.schoolId, studentId: dto.studentId });
        throw emailInUse();
      }
      userResponse = this.toUserResponse(existingUser);
    }

    try {
      await this.roleSyncService.assignSchoolRole(
        userResponse.userId,
        dto.schoolId,
        'Student',
        context,
        dto.studentId,
      );
      this.logger.log(`Student role assigned: ${userResponse.userId} at school ${dto.schoolId}`);
    } catch (error: any) {
      this.logger.error(
        `Failed to assign Student role for user ${userResponse.userId}: ${error.message}`,
        error.stack,
      );
      throw new InternalServerErrorException({
        code: 'STUDENT_ROLE_WRITE_FAILED',
        message: 'The login was made but its student access could not be saved; try again to finish',
      });
    }

    this.eventsService.publishUserCreated(
      context.tenantId,
      userResponse.userId,
      userResponse.email,
      'TenantUser',
    ).catch(err => this.logger.error('Failed to publish StudentAccountCreated event', err));

    return {
      ...userResponse,
      schoolId: dto.schoolId,
      studentId: dto.studentId,
      schoolRole: 'Student' as const,
    };
  }

  /** True when the account was made for this student and holds no access but theirs. */
  private async isLoginOfStudent(user: User, studentId: string, context: RequestContext): Promise<boolean> {
    if ((user.globalRole && user.globalRole !== 'TenantUser') || user.staffId) return false;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rows = await this.dynamoDBClient.query<RoleAssignment>(client, context.tenantId, `USER#${user.userId}#ROLE#`);
    const grants = rows.items.flatMap(liveGrants);
    const own = grants.filter((g) => g.role === 'Student' && g.sourceId === studentId);
    if (grants.some((g) => g.role !== 'Student' || (!!g.sourceId && g.sourceId !== studentId))) return false;
    return own.length > 0 || user.studentLoginFor === studentId;
  }

  /**
   * Look up an existing user by email within the current tenant.
   */
  /** CORE-5.B10 — the tenant user with this email: its id and account status only. */
  async lookupByEmail(email: string, context: RequestContext): Promise<(SchoolUserLookupResponseDto & { studentLogin?: true }) | null> {
    const user = await this.findUserByEmail(email, context);
    if (!user) return null;
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const studentLogin = await isStudentOnlyLogin(this.dynamoDBClient, client, context.tenantId, user);
    return { userId: user.userId, accountStatus: user.status, ...(studentLogin && { studentLogin }) };
  }

  private async findUserByEmail(
    email: string,
    context: RequestContext,
  ): Promise<User | null> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const result = await this.dynamoDBClient.queryGSI<User>(
      client,
      'GSI1',
      GSIKeyBuilder.emailLookup(email.toLowerCase()),
      `TENANT#${context.tenantId}`,
      'eq',
    );
    return result.items[0] ?? null;
  }

  /**
   * Resolve a userId to its display name. Used by cross-service receipt
   * rendering (finance) to replace recorder UUIDs with human-readable
   * names on customer-facing documents. Returns null when the user no
   * longer exists (e.g. deactivated staff) so the caller can degrade
   * gracefully instead of 5xx-ing the receipt.
   *
   * Precedence: explicit `displayName` → "firstName lastName" → null.
   *
   * Email is intentionally NOT a fallback here — the underlying endpoint
   * `GET /users/:id/display-name` is permissive intra-tenant (parents
   * resolving the recorder's name on a receipt), and email is more
   * sensitive PII than a first/last name. Email is only exposed on the
   * self-or-admin `GET /users/:id` route. Callers should treat a null
   * return as "no human-readable identifier available" and degrade
   * (finance falls back to the student name on the receipt).
   */
  async getUserDisplayName(
    userId: string,
    context: RequestContext,
  ): Promise<string | null> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const read = (id: string) => this.dynamoDBClient.getItem<User>(client, context.tenantId, EntityKeyBuilder.user(id));
    let user = await read(userId);
    if (!user) {
      // A replaced or retired login is still named on past records.
      const alias = await this.dynamoDBClient.getItem<{ userId: string }>(client, context.tenantId, `USER_ALIAS#${userId}`);
      if (alias) user = await read(alias.userId);
    }

    if (!user) return null;

    if (user.displayName && user.displayName.trim().length > 0) {
      return user.displayName.trim();
    }
    const composed = `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim();
    if (composed.length > 0) return composed;
    return null;
  }

  /**
   * Convert User entity to response DTO
   */
  private toUserResponse(user: User, cognito: CognitoAccountState = {}): UserResponseDto {
    return {
      userId: user.userId,
      staffId: user.staffId,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      displayName: user.displayName,
      phone: user.phone,
      avatarUrl: user.avatarUrl,
      address: user.address,
      globalRole: user.globalRole,
      status: user.status,
      accountStatus: accountStatusOf(user, cognito),
      ...(user.lastInvitedAt && { lastInvitedAt: user.lastInvitedAt }),
      lastLoginAt: user.lastLoginAt,
      mfaEnabled: user.mfaEnabled,
      ...photoFieldsOf({ kind: 'users', id: user.userId }, user),
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };
  }

  /**
   * CORE-9.B01 (SEC-10) — taking access away ends it now instead of at token
   * expiry: every session row of the user is revoked
   * and Cognito signs the user out everywhere (refresh tokens die), with an
   * ACCESS_REVOKED audit row. The caller has already disabled the account in
   * Cognito where its policy says so. Role changes and staff terminations
   * already end sessions on their own path.
   */
  async revokeAccess(user: Pick<User, 'userId' | 'cognitoUsername'>, reason: string, context: RequestContext): Promise<number> {
    const { revokedCount } = await this.authService.invalidateAllUserSessions(context.tenantId, user.userId, user.cognitoUsername, reason);
    await this.peopleAudit.record(context, {
      action: 'ACCESS_REVOKED',
      ...userAuditTarget(user.userId),
      after: { sessionsRevoked: revokedCount },
      reason,
    });
    recordCoreMetric('AccessRevoked', { service: 'identity', reason });
    return revokedCount;
  }

  /**
   * CORE-8.B06 (DATA-04) — the Cognito user for a new account, created with
   * `MessageAction: 'SUPPRESS'`. If the username already exists in this
   * tenant (an earlier attempt created it and failed before its USER row),
   * it is adopted; in another tenant the email is in use.
   */
  private async createOrAdoptCognitoUser(
    email: string,
    tenantId: string,
    tenantTier: string,
    dto: CreateUserDto,
    tenantName?: string,
  ): Promise<{ userId: string; created: boolean }> {
    try {
      const response = await this.cognitoClient.send(new AdminCreateUserCommand({
        UserPoolId: this.userPoolId,
        Username: email,
        MessageAction: 'SUPPRESS',
        TemporaryPassword: dto.temporaryPassword,
        UserAttributes: [
          { Name: 'email', Value: email },
          { Name: 'email_verified', Value: 'true' },
          { Name: 'given_name', Value: dto.firstName },
          { Name: 'family_name', Value: dto.lastName },
          { Name: 'custom:tenantId', Value: tenantId },
          { Name: 'custom:userRole', Value: dto.globalRole || 'TenantUser' },
          { Name: 'custom:tenantTier', Value: tenantTier },
          ...(tenantName ? [{ Name: 'custom:tenantName', Value: tenantName }] : []),
        ],
      }));
      return { userId: response.User?.Attributes?.find((a) => a.Name === 'sub')?.Value || uuid(), created: true };
    } catch (err: unknown) {
      if ((err as { name?: string }).name !== 'UsernameExistsException') throw err;
      const existing = await this.cognitoClient.send(new AdminGetUserCommand({ UserPoolId: this.userPoolId, Username: email }));
      const attr = (name: string) => existing.UserAttributes?.find((a) => a.Name === name)?.Value;
      const sub = attr('sub');
      if (attr('custom:tenantId') !== tenantId || !sub) {
        throw emailInUse();
      }
      return { userId: sub, created: false };
    }
  }

  /**
   * CORE-8.B05 (LC-12) — taking an account away from a TenantAdmin (demote,
   * disable, delete) needs another TenantAdmin who can sign in to remain,
   * counted over every page; nobody does it to their own account.
   */
  private async assertAdminRemains(client: DynamoDBDocumentClient, context: RequestContext, target: User): Promise<void> {
    if (target.userId === context.userId) {
      throw new ConflictException({ code: 'SELF_DEACTIVATION_FORBIDDEN', message: 'Another TenantAdmin must change your own account' });
    }
    if (target.globalRole !== 'TenantAdmin') return;
    let cursor: Record<string, unknown> | undefined;
    do {
      const page = await this.dynamoDBClient.query<User>(
        client, context.tenantId, 'USER#', 'entityType = :type AND globalRole = :role', { ':type': 'USER', ':role': 'TenantAdmin' }, undefined, 500, cursor,
      );
      if (page.items.some((u) => u.userId !== target.userId && accountStatusOf(u) === 'active')) return;
      cursor = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString()) : undefined;
    } while (cursor);
    throw new ConflictException({ code: 'LAST_TENANT_ADMIN', message: 'This is the last TenantAdmin who can sign in; make another one first' });
  }

  /** Cognito's view of one user (Enabled, UserStatus); empty when it cannot be read, and the row decides. */
  private async cognitoState(user: Pick<User, 'cognitoUsername'>): Promise<CognitoAccountState> {
    if (!user.cognitoUsername || !this.userPoolId) return {};
    try {
      const out = await this.cognitoClient.send(new AdminGetUserCommand({ UserPoolId: this.userPoolId, Username: user.cognitoUsername }));
      return { enabled: out.Enabled !== false, userStatus: out.UserStatus };
    } catch (err: unknown) {
      if ((err as { name?: string }).name === 'UserNotFoundException') return { enabled: false };
      this.logger.warn({ action: 'users.cognito_state_unavailable', error: (err as { name?: string }).name });
      return {};
    }
  }
}

// An unsearched list only drops rows the FilterExpression rejects, so it
// reads in smaller pages than a search does.
const UNSEARCHED_READ_PAGE_SIZE = 100;


/** Whether `user` matches an already-normalised term on email, name parts, full name or display name. */
export function userMatchesSearch(
  user: Pick<User, 'email' | 'firstName' | 'lastName' | 'displayName'>,
  term: string,
): boolean {
  return [
    user.email,
    user.firstName,
    user.lastName,
    `${user.firstName ?? ''} ${user.lastName ?? ''}`,
    user.displayName,
  ].some(candidate => normalizeSearch(candidate).includes(term));
}
