import { ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, forwardRef } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { CreateStaffAccountDto, CreateStaffWithUserDto, StaffAccountResultDto, StaffResponseDto, StaffWithUserResponseDto } from '@aibrains/shared-types';
import { maskEmail } from '@app/logger';
import { decide, normaliseEmail } from '@app/common-utils';
import { emailInUse } from '../common/errors/email-in-use';
import { assertDeliverableEmail } from '../common/errors/email-not-deliverable';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { EntityKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import { StaffKeyBuilder, type Staff, type StaffRole } from '../common/entities/staff.entity';
import type { User } from '../common/entities/user.entity';
import { RoleSyncService } from '../roles/role-sync.service';
import { staffRoleToSchoolRole } from '../common/utils/role-mapper';
import { ROLE_SENIORITY } from '../common/entities/role-assignment.entity';
import { schoolAnswers } from '../roles/school-answers';
import { StaffReadScopeService } from '../common/services/staff-read-scope.service';
import { UsersService } from '../users/users.service';
import { StaffService } from './staff.service';
import { assertAssignable } from './staff-assignment.service';
import { accessStatusOf } from './staff-access-status';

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
    private readonly scope: StaffReadScopeService,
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
    // A principal is checked first, so a refusal says nothing about the record.
    if (context.globalRole !== 'TenantAdmin') await this.assertPrincipalMayGive(client, staff, dto, context);
    if (!staff) throw new NotFoundException('Staff member not found');
    if (staff.userId) throw new ConflictException({ code: 'STAFF_ALREADY_HAS_LOGIN', message: 'This staff member already has a login' });
    assertAssignable(staff);

    const email = normaliseEmail(staff.email);
    const existing = await this.userByEmail(client, email, context);
    // Linking hands an existing login a role, so only the admin does it.
    if (existing && context.globalRole !== 'TenantAdmin') {
      throw new ForbiddenException({ code: 'SIGN_IN_LINK_ADMIN_ONLY', message: 'This email already has a sign-in. Only the tenant admin can link it' });
    }
    if (!existing) assertDeliverableEmail(email);
    if (existing?.staffId && existing.staffId !== staffId) {
      throw new ConflictException({ code: 'USER_LINKED_TO_OTHER_STAFF', message: `${maskEmail(email)} already signs in as another staff member` });
    }
    const userId = existing?.userId
      ?? await this.createUser({ firstName: staff.firstName, lastSurname: staff.lastSurname, globalRole: 'TenantUser', temporaryPassword: dto.temporaryPassword }, email, context);
    await this.link(client, staffId, userId, context);
    await this.syncActiveAssignments(client, staff, userId, context);

    const outcome = existing ? 'linked' : 'created';
    this.logger.log({ action: 'staff_account.login_given', outcome });
    return { staffId, userId, outcome, accessStatus: existing ? accessStatusOf(existing) : 'invited' };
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

  /** Both links in one write; a link to someone else on either side is 409 STAFF_USER_LINK_CONFLICT. */
  async link(client: DynamoDBDocumentClient, staffId: string, userId: string, context: RequestContext): Promise<void> {
    const table = this.dynamoDBClient.getTableName();
    const now = new Date().toISOString();
    try {
      await this.dynamoDBClient.transactWrite(client, [
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: StaffKeyBuilder.staff(staffId) },
            UpdateExpression: 'SET userId = :userId, updatedAt = :now, updatedBy = :by',
            ConditionExpression: 'attribute_exists(entityKey) AND (attribute_not_exists(userId) OR userId = :userId)',
            ExpressionAttributeValues: { ':userId': userId, ':now': now, ':by': context.userId },
          },
        },
        {
          Update: {
            TableName: table,
            Key: { tenantId: context.tenantId, entityKey: EntityKeyBuilder.user(userId) },
            UpdateExpression: 'SET staffId = :staffId, updatedAt = :now, updatedBy = :by',
            ConditionExpression: 'attribute_exists(entityKey) AND (attribute_not_exists(staffId) OR staffId = :staffId)',
            ExpressionAttributeValues: { ':staffId': staffId, ':now': now, ':by': context.userId },
          },
        },
      ]);
    } catch (err: unknown) {
      if ((err as { name?: string }).name === 'TransactionCanceledException') {
        throw new ConflictException({ code: 'STAFF_USER_LINK_CONFLICT', message: 'The staff member or the user is already linked to someone else' });
      }
      throw err;
    }
  }

  /**
   * "Who can do what": the school's answer may let its principal give a sign-in.
   * Every school the person works at must allow it, only for a role below the
   * principal's, and never with a password the principal chose.
   */
  private async assertPrincipalMayGive(client: DynamoDBDocumentClient, staff: Staff | null, dto: CreateStaffAccountDto, context: RequestContext): Promise<void> {
    const refuse = () => new ForbiddenException({ code: 'SIGN_IN_NOT_ALLOWED', message: 'You cannot give this person a sign-in. Ask the tenant admin' });
    if (!staff || dto.temporaryPassword) throw refuse();
    const assignments = await this.activeAssignments(client, staff, context);
    if (assignments.length === 0) throw refuse();
    const mine = await this.scope.principalSchools(context);
    for (const a of assignments) {
      const role = staffRoleToSchoolRole(a.role as StaffRole);
      if (!mine.has(a.schoolId)) throw refuse();
      const answers = await schoolAnswers(this.dynamoDBClient, client, context, a.schoolId);
      const { allowed } = decide('staffSignIns', { isTenantAdmin: false, roles: ['Principal'] }, answers, {
        moneyApprovals: false,
        givingSeniority: ROLE_SENIORITY[role],
        ownSeniority: ROLE_SENIORITY.Principal,
      });
      if (!allowed) throw refuse();
    }
  }

  private async activeAssignments(client: DynamoDBDocumentClient, staff: Pick<StaffResponseDto, 'staffId' | 'schoolAssignments'>, context: RequestContext): Promise<Array<Pick<AssignmentRow, 'schoolId' | 'role'>>> {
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
    const assignments = [
      ...rows,
      ...(staff.schoolAssignments ?? []).filter((a) => !a.endDate && !rowSchools.has(a.schoolId)),
    ];
    return assignments;
  }

  /** The staff roles of every active assignment (rows, and legacy embedded ones at schools without a row). */
  async syncActiveAssignments(client: DynamoDBDocumentClient, staff: Pick<StaffResponseDto, 'staffId' | 'schoolAssignments'>, userId: string, context: RequestContext): Promise<number> {
    const assignments = await this.activeAssignments(client, staff, context);
    for (const a of assignments) {
      await this.roleSync.syncRoleAssignment(userId, a.schoolId, a.role as StaffRole, context, staff.staffId);
    }
    return assignments.length;
  }
}
