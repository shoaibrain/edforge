/**
 * Users Controller - User management endpoints
 * 
 * @module UsersController
 * @description Provides RESTful endpoints for user management operations
 */

import {
  Controller,
  Get,
  Post,
  Patch,
  Put,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
  HttpCode,
  HttpStatus,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  Headers,
} from '@nestjs/common';
import { Request } from 'express';
import { UsersService } from './users.service';
import type { PresenceItem } from './presence';
import type { TestSinkMessage } from '@app/common-utils';
import { AuthService } from '../auth/auth.service';
import { RolesService } from '../roles/roles.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { TenantCredentials, TenantContext } from '@app/auth';
import {
  CreateUserDtoZ,
  CreateParentAccountDtoZ,
  CreateStudentAccountDtoZ,
  UpdateUserDtoZ,
  UpdatePreferencesDtoZ,
  ChangeGlobalRoleDtoZ,
  SendInvitationDtoZ,
  UserListQueryDtoZ,
  UserTimelineQueryDtoZ,
} from '../common/dto/zod-dtos';
import type {
  UserResponseDto,
  UserAssignmentsResponseDto,
  CurrentUserProfileDto,
  ParentAccountResponseDto,
  StudentAccountResponseDto,
  UserInvitationListDto,
  UserTimelinePageDto,
  SendInvitationResultDto,
  UserListPageDto,
  UserSummaryDto,
} from '@aibrains/shared-types';
import { RequestContext } from '../common/entities';
import { RequireGlobalRole } from '../common/decorators/require-global-role.decorator';
import { GlobalRoleGuard } from '../common/guards/global-role.guard';
import { IdempotencyConflictError, IdempotencyService } from '../common/services/idempotency.service';

@Controller('users')
@UseGuards(JwtAuthGuard)
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly authService: AuthService,
    private readonly rolesService: RolesService,
    private readonly idempotency: IdempotencyService,
  ) {}

  /**
   * Create a new user
   * POST /users
   */
  @Post()
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async createUser(
    @Body() createUserDto: CreateUserDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<UserResponseDto> {
    const context = this.buildContext(tenant, req);
    const invite = async () => {
      await this.usersService.assertNotUnjoinedStaffEmail(createUserDto.email, context);
      return this.usersService.createUser(createUserDto, context);
    };
    if (!idempotencyKey) return invite();
    // CORE-8.B06 (DATA-04) — a retry with the same key and body gets the first response.
    let key: string;
    try {
      key = this.idempotency.validateKey(idempotencyKey);
    } catch (err: unknown) {
      throw new BadRequestException({ code: 'INVALID_IDEMPOTENCY_KEY', message: (err as Error).message });
    }
    try {
      const { value } = await this.idempotency.runOnce(context, {
        idempotencyKey: key,
        requestSignature: 'POST /users',
        requestBody: createUserDto,
        executor: invite,
      });
      return value;
    } catch (err: unknown) {
      if (err instanceof IdempotencyConflictError) throw new ConflictException({ code: err.errorCode, message: err.message });
      throw err;
    }
  }

  /**
   * Create a parent portal account
   * POST /users/parent-accounts
   *
   * Creates a TenantUser with 'Parent' SchoolRole at the specified school.
   * Must be defined BEFORE GET /users/:id to avoid route conflicts.
   */
  @Post('parent-accounts')
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async createParentAccount(
    @Body() dto: CreateParentAccountDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<ParentAccountResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.usersService.createParentAccount(dto, context);
  }

  /**
   * Create a student portal account
   * POST /users/student-accounts
   *
   * Creates a TenantUser with 'Student' SchoolRole at the specified school.
   */
  @Post('student-accounts')
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async createStudentAccount(
    @Body() dto: CreateStudentAccountDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<StudentAccountResponseDto> {
    const context = this.buildContext(tenant, req);
    return this.usersService.createStudentAccount(dto, context);
  }

  /**
   * List/search users for tenant
   * GET /users?search=john&status=active&globalRole=TenantUser&schoolId=xxx&role=Teacher&limit=50&cursor=...
   */
  /**
   * CORE-8.B09 (UX-07, UX-09) — the users list: server-side filters
   * (search, status, account status, global role, school, school role), a
   * cursor, and each user with their roles per school and account status.
   */
  @Get()
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async listUsers(
    @Query() query: UserListQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<UserListPageDto> {
    return this.usersService.listUsersPage(query, this.buildContext(tenant, req));
  }

  /** #2398 — what the test sink holds for this test tenant (newest first, last 72 hours). 404 on any other tenant. Before `:id`. */
  @Get('test-sink')
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async getTestSink(
    @Query('since') since: string | undefined,
    @Query('to') to: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<{ items: TestSinkMessage[] }> {
    return this.usersService.testSink(this.buildContext(tenant, req), { since, to });
  }

  /** #1551 — the `GET /users` population counted by account status. Before `:id`. */
  @Get('summary')
  async getUsersSummary(
    @Query('view') view: string | undefined,
    @Query('userIds') userIds: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<UserSummaryDto | { items: PresenceItem[] }> {
    const isAdmin = tenant.globalRole === 'TenantAdmin';
    if (view === 'presence') {
      const ids = userIds === undefined ? undefined : [...new Set(userIds.split(',').map((x) => x.trim()).filter(Boolean))];
      if (ids && ids.length > 200) throw new BadRequestException({ code: 'TOO_MANY_USER_IDS', message: 'userIds takes at most 200 ids' });
      return this.usersService.presence(this.buildContext(tenant, req), isAdmin, ids);
    }
    if (view !== undefined) throw new BadRequestException({ code: 'UNSUPPORTED_VIEW', message: 'Use ?view=presence' });
    if (!isAdmin) throw new ForbiddenException('Requires one of: TenantAdmin');
    return this.usersService.summary(this.buildContext(tenant, req));
  }

  /**
   * Get current authenticated user (Cognito-first)
   * GET /users/me
   * 
   * This route must be defined BEFORE /users/:id to avoid route conflicts.
   * Uses Cognito-first pattern: always gets user from Cognito, optionally enriches with DynamoDB.
   * Returns full user profile including school assignments for Shell context initialization.
   */
  @Get('me')
  async getCurrentUser(
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<CurrentUserProfileDto> {
    const context = this.buildContext(tenant, req);
    // Use AuthService.getCurrentUser() which implements Cognito-first pattern
    const currentUser = await this.authService.getCurrentUser(context);
    
    // Try to get full user record from DynamoDB if it exists (for additional fields)
    let dynamoUser: UserResponseDto | null = null;
    try {
      dynamoUser = await this.usersService.getUser(context.userId, context);
    } catch {
      // DynamoDB record doesn't exist yet - that's OK, use Cognito data only
      // This is expected for users created via Cognito Hosted UI or provisioning
    }
    
    // Get school assignments with school names for Shell context
    const [schoolAssignments, tenantIdentity] = await Promise.all([
      this.usersService.getUserAssignments(context.userId, context, { workableSchoolsOnly: true }),
      this.usersService.getTenantIdentity(context),
    ]);
    const assignments = dynamoUser?.staffId
      ? await this.usersService.withStaffKinds(schoolAssignments, dynamoUser.staffId, context)
      : schoolAssignments;
    
    // Merge Cognito data (source of truth) with DynamoDB data (extensions)
    // Cognito fields take precedence for core identity, DynamoDB provides extensions
    return {
      userId: currentUser.user.userId,
      email: currentUser.user.email,
      firstName: currentUser.user.firstName,
      lastName: currentUser.user.lastName,
      displayName: dynamoUser?.displayName || `${currentUser.user.firstName} ${currentUser.user.lastName}`.trim(),
      phone: dynamoUser?.phone || undefined,
      avatarUrl: dynamoUser?.avatarUrl || undefined,
      address: dynamoUser?.address || undefined,
      globalRole: currentUser.user.globalRole as 'TenantAdmin' | 'TenantUser',
      status: dynamoUser?.status || 'active' as 'active' | 'inactive' | 'pending' | 'suspended',
      tenantId: context.tenantId,
      ...tenantIdentity,
      assignments,
      defaultSchoolId: currentUser.user.preferences?.defaultSchoolId,
      lastLoginAt: dynamoUser?.lastLoginAt || undefined,
      mfaEnabled: dynamoUser?.mfaEnabled || undefined,
      photoVersion: dynamoUser?.photoVersion,
      photoUrl: dynamoUser?.photoUrl,
      createdAt: dynamoUser?.createdAt || new Date().toISOString(),
      updatedAt: dynamoUser?.updatedAt || new Date().toISOString(),
    };
  }

  /**
   * Presence heartbeat: PUT /users/me?view=presence. Before `:id`.
   * Throttled server-side to one write per 90 s per user.
   */
  @Put('me')
  async presence(
    @Query('view') view: string | undefined,
    @Query('hidden') hidden: string | undefined,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<{ lastSeenAt: string }> {
    if (view !== 'presence') throw new BadRequestException({ code: 'UNSUPPORTED_VIEW', message: 'Use ?view=presence' });
    const context = this.buildContext(tenant, req);
    if (hidden !== undefined) {
      if (hidden !== 'true' && hidden !== 'false') throw new BadRequestException({ code: 'INVALID_HIDDEN', message: 'hidden must be true or false' });
      await this.usersService.setPresenceHidden(context.userId, hidden === 'true', context);
    }
    const out = await this.usersService.recordPresence(context.userId, context);
    return { lastSeenAt: out.lastSeenAt };
  }

  /**
   * Get current user's resolved permissions across all school roles
   * GET /users/me/permissions
   *
   * Must be defined BEFORE /users/:id to avoid route conflicts.
   */
  @Get('me/permissions')
  async getMyPermissions(
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ) {
    const context = this.buildContext(tenant, req);
    return this.rolesService.getUserPermissions(context.userId, context);
  }

  /**
   * Get a user's display name only.
   * GET /users/:id/display-name
   *
   * Permissive intra-tenant lookup: any authenticated user in the same
   * tenant can resolve another user's display name. Returns ONLY the
   * display name (no email, phone, role, status) so the surface is as
   * narrow as possible. Used by cross-service rendering (finance receipts
   * resolving the recorder UUID → human name) where the caller is
   * typically a parent and `assertSelfOrAdmin` on `GET /users/:id`
   * would 403.
   *
   * Must be defined BEFORE `@Get(':id')` to avoid NestJS routing the
   * `display-name` path-segment as an `:id` value.
   */
  /**
   * CORE-8.B03 (LC-09) — the invitations sent to a user, newest first.
   * GET /users/:id/invitations
   */
  @Get(':id/invitations')
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async listInvitations(
    @Param('id') userId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<UserInvitationListDto> {
    return this.usersService.listInvitations(userId, this.buildContext(tenant, req));
  }

  /**
   * CORE-10.B01 (DATA-01) — the user's access timeline, newest first.
   * GET /users/:id/timeline
   */
  @Get(':id/timeline')
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async timeline(
    @Param('id') userId: string,
    @Query() query: UserTimelineQueryDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<UserTimelinePageDto> {
    return this.usersService.timeline(userId, query, this.buildContext(tenant, req));
  }

  /**
   * CORE-8.B04 (LC-09) — resend a user's invitation, or re-issue it when it
   * has lapsed. POST /users/:id/invitations
   */
  @Post(':id/invitations')
  @HttpCode(HttpStatus.CREATED)
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async sendInvitation(
    @Param('id') userId: string,
    @Body() _body: SendInvitationDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<SendInvitationResultDto> {
    return this.usersService.sendInvitation(userId, this.buildContext(tenant, req));
  }

  @Get(':id/display-name')
  async getUserDisplayName(
    @Param('id') userId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
  ): Promise<{ userId: string; displayName: string | null }> {
    const context = this.buildContext(tenant, req);
    const displayName = await this.usersService.getUserDisplayName(userId, context);
    return { userId, displayName };
  }

  /**
   * Get user by ID
   * GET /users/:id
   * Self-access or TenantAdmin
   */
  @Get(':id')
  async getUser(
    @Param('id') userId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<UserResponseDto> {
    const context = this.buildContext(tenant, req);
    this.assertSelfOrAdmin(userId, context);
    return this.usersService.getUser(userId, context);
  }

  /**
   * Change user's global role (promote/demote)
   * PATCH /users/:id/global-role
   * TenantAdmin only. Cannot change own role.
   *
   * This route MUST be defined BEFORE PATCH /users/:id to avoid NestJS routing conflicts.
   */
  @Patch(':id/global-role')
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async changeGlobalRole(
    @Param('id') userId: string,
    @Body() changeGlobalRoleDto: ChangeGlobalRoleDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<{ userId: string; previousRole: string; newRole: string; sessionsRevoked: number }> {
    const context = this.buildContext(tenant, req);
    return this.usersService.changeGlobalRole(userId, changeGlobalRoleDto.globalRole, context);
  }

  /**
   * Update user
   * PATCH /users/:id
   * Self-edit (limited fields) or TenantAdmin (all fields)
   */
  @Patch(':id')
  async updateUser(
    @Param('id') userId: string,
    @Body() updateUserDto: UpdateUserDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<UserResponseDto> {
    const context = this.buildContext(tenant, req);
    const isSelf = context.userId === userId;
    const isAdmin = context.globalRole === 'TenantAdmin';

    if (!isSelf && !isAdmin) {
      throw new ForbiddenException('Can only update your own profile or require TenantAdmin');
    }

    // Non-admin self-edit: restrict to safe fields only
    if (isSelf && !isAdmin) {
      const SELF_EDITABLE_FIELDS = ['firstName', 'lastName', 'displayName', 'phone', 'avatarUrl', 'address'];
      const dto = updateUserDto as Record<string, unknown>;
      for (const key of Object.keys(dto)) {
        if (!SELF_EDITABLE_FIELDS.includes(key)) {
          throw new ForbiddenException(`Cannot modify field '${key}' — requires TenantAdmin`);
        }
      }
    }

    return this.usersService.updateUser(userId, updateUserDto, context);
  }

  /**
   * Delete user (soft delete)
   * DELETE /users/:id
   * TenantAdmin only, cannot delete self
   */
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireGlobalRole('TenantAdmin')
  @UseGuards(GlobalRoleGuard)
  async deleteUser(
    @Param('id') userId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request,
    @Query('purge') purge?: string,
  ): Promise<void> {
    const context = this.buildContext(tenant, req);
    if (context.userId === userId) {
      throw new ForbiddenException('Cannot delete your own account');
    }
    if (purge === 'true') {
      return this.usersService.purgeUser(userId, context);
    }
    return this.usersService.deleteUser(userId, context);
  }

  /**
   * Get user preferences
   * GET /users/:id/preferences
   * Self-access or TenantAdmin
   */
  @Get(':id/preferences')
  async getPreferences(
    @Param('id') userId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ) {
    const context = this.buildContext(tenant, req);
    this.assertSelfOrAdmin(userId, context);
    return this.usersService.getPreferences(userId, context);
  }

  /**
   * Update user preferences
   * PATCH /users/:id/preferences
   * Self-access or TenantAdmin
   */
  @Patch(':id/preferences')
  async updatePreferences(
    @Param('id') userId: string,
    @Body() updatePreferencesDto: UpdatePreferencesDtoZ,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ) {
    const context = this.buildContext(tenant, req);
    this.assertSelfOrAdmin(userId, context);
    return this.usersService.updatePreferences(userId, updatePreferencesDto, context);
  }

  /**
   * Get user's school assignments
   * GET /users/:id/assignments
   * Self-access or TenantAdmin
   */
  @Get(':id/assignments')
  async getUserAssignments(
    @Param('id') userId: string,
    @TenantCredentials() tenant: TenantContext,
    @Req() req: Request
  ): Promise<UserAssignmentsResponseDto> {
    const context = this.buildContext(tenant, req);
    this.assertSelfOrAdmin(userId, context);
    const assignments = await this.usersService.getUserAssignments(userId, context);
    return {
      userId,
      assignments,
    };
  }

  /**
   * Build request context from tenant credentials
   */
  private buildContext(tenant: TenantContext, req: Request): RequestContext {
    return {
      userId: tenant.userId,
      tenantId: tenant.tenantId,
      email: tenant.email,
      globalRole: tenant.globalRole,
      jwtToken: req.headers.authorization?.replace('Bearer ', '') || '',
      username: tenant.username,
    };
  }

  /**
   * Assert the caller is either the target user or a TenantAdmin
   */
  private assertSelfOrAdmin(targetUserId: string, context: RequestContext): void {
    if (context.userId !== targetUserId && context.globalRole !== 'TenantAdmin') {
      throw new ForbiddenException('Access denied: requires self-access or TenantAdmin');
    }
  }
}
