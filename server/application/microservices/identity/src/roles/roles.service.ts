/**
 * Roles Service - ABAC Role Assignment Management
 */

import { recordIamFailure, versionConflictOr, versionGuardIfOn, withGuard } from '@app/common-utils';
import { isReadAction, SCHOOL_ARCHIVED } from '../common/guards/school-archived';
import { accessLockKey } from '@app/auth';
import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { queryEveryPage } from '../common/services/query-pages';
import { IdentityEventsService } from '../common/services/identity-events.service';
import {
  effectiveGrants,
  effectiveSchoolRoles,
  replaceGrants,
  rolesFromGrants,
  sameGrants,
  ROLE_SENIORITY,
  RoleAssignment,
  RoleGrant,
  createRoleAssignment,
  DEFAULT_ROLE_PERMISSIONS,
  PermissionAction,
} from '../common/entities/role-assignment.entity';
import { matchesPermission } from '../common/utils/permission-matcher';
import { liveGrants } from './role-sync.service';
import { noticesAllowed, SCHOOL_NOTICES, schoolAnswers, withSchoolAnswers } from './school-answers';
import { PeopleAuditService, roleAuditSnapshot, roleAuditTarget } from '../common/services/people-audit.service';
import { PERMISSION_REGISTRY } from '../common/constants/permission-registry';
import {
  EntityKeyBuilder,
  GSIKeyBuilder,
  RequestContext,
  GlobalRole,
  SchoolRole,
} from '../common/entities/base.entity';
import type {
  AssignRoleDto,
  UpdateRoleDto,
  RoleAssignmentResponseDto,
  UserRolesResponseDto,
  CheckPermissionDto,
  CheckPermissionResponseDto,
  DeactivateRoleDto,
  ChangeSchoolRoleDto,
  UserPermissionsResponseDto,
} from '@aibrains/shared-types';

/**
 * Every registry `resource:action` a role row allows, decided as
 * `checkPermission` decides it: a matching deny override refuses, a matching
 * allow override grants, otherwise any default of any role on the row grants
 * (CORE-4.B06, DATA-11).
 */
export function resolveRowPermissions(row: Pick<RoleAssignment, 'role' | 'roles' | 'permissionOverrides'>): string[] {
  const defaults = effectiveSchoolRoles(row).flatMap((r) => DEFAULT_ROLE_PERMISSIONS[r] || []);
  const out: string[] = [];
  for (const { resource, actions } of PERMISSION_REGISTRY) {
    for (const action of actions) {
      const overrides = (row.permissionOverrides ?? []).filter((o) => matchesPermission(`${o.resource}:${o.action}`, resource, action));
      const allowed = overrides.some((o) => o.effect === 'deny')
        ? false
        : overrides.some((o) => o.effect === 'allow') || defaults.some((p) => matchesPermission(p, resource, action));
      if (allowed) out.push(`${resource}:${action}`);
    }
  }
  return out;
}

/** A role that asks for, approves or records money. Only the tenant admin gives one. */
export const handlesMoney = (role: RoleAssignment['role']): boolean =>
  ['billing', 'expenses', 'payroll'].some((resource) =>
    ['create', 'update', 'manage', 'approve'].some((action) =>
      (DEFAULT_ROLE_PERMISSIONS[role] ?? []).some((p) => matchesPermission(p, resource, action))));

/**
 * The role a write gives, preferring one that handles money. Removing the row's
 * end date or moving it later gives every role the row keeps again.
 */
function givenRole(
  row: RoleAssignment,
  newRole: RoleAssignment['role'] | undefined,
  expiresAt: string | null | undefined,
): RoleAssignment['role'] | undefined {
  const later = !!row.expiresAt && expiresAt !== undefined && (expiresAt === null || new Date(expiresAt) > new Date(row.expiresAt));
  const kept = later ? effectiveSchoolRoles(row).filter((r) => !newRole || r !== row.role) : [];
  return [...(newRole ? [newRole] : []), ...kept].find(handlesMoney) ?? newRole;
}

@Injectable()
export class RolesService {
  private readonly logger = new Logger(RolesService.name);

  /** CORE-4.B10 — one people audit row per role write. */
  readonly peopleAudit: PeopleAuditService;

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly eventsService: IdentityEventsService,
  ) {
    this.peopleAudit = new PeopleAuditService(dynamoDBClient);
  }

  /**
   * Assign a role to a user for a specific school
   */
  async assignRole(
    userId: string,
    assignRoleDto: AssignRoleDto,
    context: RequestContext
  ): Promise<RoleAssignmentResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Check if user has permission to assign roles
    if (context.globalRole !== 'TenantAdmin') {
      // Check if user is Principal of the target school
      const assignerRole = await this.dynamoDBClient.getItem<RoleAssignment>(
        client,
        context.tenantId,
        EntityKeyBuilder.roleAssignment(context.userId, assignRoleDto.schoolId)
      );

      if (!assignerRole || assignerRole.role !== 'Principal') {
        throw new ForbiddenException('Only TenantAdmin or School Principal can assign roles');
      }

      // Escalation prevention: cannot assign a role at or above own seniority
      const assignerSeniority = ROLE_SENIORITY[assignerRole.role] ?? 0;
      const targetSeniority = ROLE_SENIORITY[assignRoleDto.role] ?? 0;
      if (targetSeniority >= assignerSeniority) {
        throw new ForbiddenException(
          `Cannot assign role '${assignRoleDto.role}' (seniority ${targetSeniority}) — ` +
          `at or above your role '${assignerRole.role}' (seniority ${assignerSeniority})`
        );
      }
    }

    await this.assertCanDelegate('assign', userId, assignRoleDto.schoolId, context, {
      permissionOverrides: !!assignRoleDto.permissionOverrides?.length,
      givingRole: assignRoleDto.role,
    });

    // Only TenantAdmin can assign Principal
    if (assignRoleDto.role === 'Principal' && context.globalRole !== 'TenantAdmin') {
      throw new ForbiddenException('Only TenantAdmin can assign Principal role');
    }

    // Check if role already exists
    const existingRole = await this.dynamoDBClient.getItem<RoleAssignment>(
      client,
      context.tenantId,
      EntityKeyBuilder.roleAssignment(userId, assignRoleDto.schoolId)
    );

    if (existingRole && existingRole.isActive) {
      // P0.14 multi-role: if this specific role is already in the set,
      // throw 409. Otherwise append to `roles[]` and return the updated row.
      const existingRoles = effectiveSchoolRoles(existingRole);
      if (existingRoles.includes(assignRoleDto.role)) {
        throw new ConflictException(
          `User already has role '${assignRoleDto.role}' at this school`,
        );
      }
      const now = new Date().toISOString();
      const updatedRoles = [...existingRoles, assignRoleDto.role];
      // Primary role = highest seniority in the set. The `role` field is kept
      // for backward-compat with readers that haven't switched to `roles[]`.
      const primary = updatedRoles.reduce((best, cur) =>
        (ROLE_SENIORITY[cur] ?? 0) > (ROLE_SENIORITY[best] ?? 0) ? cur : best,
      );
      const g = this.adminGrants(existingRole, (gs) => replaceGrants(gs, () => false, this.adminGrant(assignRoleDto.role, context)));
      const next = this.rolesFor(g, { role: primary, roles: updatedRoles });
      const updated = await this.dynamoDBClient.updateItem<RoleAssignment>(
        client,
        context.tenantId,
        EntityKeyBuilder.roleAssignment(userId, assignRoleDto.schoolId),
        'SET #role = :role, #roles = :roles, updatedAt = :updatedAt, ' +
          'updatedBy = :updatedBy, #version = #version + :inc' +
          ', grants = :grants',
        {
          ':role': next.role,
          ':roles': next.roles,
          ':updatedAt': now,
          ':updatedBy': context.userId,
          ':inc': 1,
          ':grants': g.grants,
        },
        undefined,
        { '#role': 'role', '#roles': 'roles', '#version': 'version' },
      );
      this.logger.log(
        `Role added (multi-role): ${userId} += ${assignRoleDto.role} at school ${assignRoleDto.schoolId}; set now [${next.roles.join(', ')}]`,
      );
      await this.peopleAudit.record(context, {
        action: 'ROLE_ADDED',
        ...roleAuditTarget(userId, assignRoleDto.schoolId),
        before: roleAuditSnapshot(existingRole),
        after: roleAuditSnapshot(updated),
      });
      return this.toRoleAssignmentResponse(updated);
    }

    // Reactivation path: if inactive role exists, reactivate via updateItem
    if (existingRole && !existingRole.isActive) {
      const now = new Date().toISOString();
      const g = this.adminGrants(existingRole, (gs) => replaceGrants(gs, () => false, this.adminGrant(assignRoleDto.role, context)));
      const next = this.rolesFor(g, { role: assignRoleDto.role, roles: [assignRoleDto.role] });
      const reactivated = await this.dynamoDBClient.updateItem<RoleAssignment>(
        client,
        context.tenantId,
        EntityKeyBuilder.roleAssignment(userId, assignRoleDto.schoolId),
        'SET #role = :role, #roles = :roles, isActive = :isActive, assignedAt = :assignedAt, assignedBy = :assignedBy, ' +
        'departmentId = :departmentId, permissionOverrides = :permissionOverrides, expiresAt = :expiresAt, ' +
        'reactivatedAt = :reactivatedAt, reactivatedFrom = :reactivatedFrom, ' +
        'deactivatedAt = :nullVal, deactivatedBy = :nullVal, deactivationReason = :nullVal, ' +
        'gsi3pk = :gsi3pk, gsi3sk = :gsi3sk, ' +
        'updatedAt = :updatedAt, updatedBy = :updatedBy, #version = #version + :inc' +
        ', grants = :grants',
        {
          ':role': next.role,
          ':roles': next.roles,
          ':isActive': true,
          ':assignedAt': now,
          ':assignedBy': context.userId,
          ':departmentId': assignRoleDto.departmentId || null,
          ':permissionOverrides': assignRoleDto.permissionOverrides || null,
          ':expiresAt': assignRoleDto.expiresAt || null,
          ':reactivatedAt': now,
          ':reactivatedFrom': existingRole.role,
          ':nullVal': null,
          ':gsi3pk': GSIKeyBuilder.schoolUsers(context.tenantId, assignRoleDto.schoolId),
          ':gsi3sk': GSIKeyBuilder.schoolUserRole(next.role, userId),
          ':updatedAt': now,
          ':updatedBy': context.userId,
          ':inc': 1,
          ':grants': g.grants,
        },
        undefined,
        { '#role': 'role', '#roles': 'roles', '#version': 'version' }
      );

      this.logger.log(`Role reactivated: ${userId} -> ${assignRoleDto.role} at school ${assignRoleDto.schoolId} (was ${existingRole.role})`);
      await this.peopleAudit.record(context, {
        action: 'ROLE_REACTIVATED',
        ...roleAuditTarget(userId, assignRoleDto.schoolId),
        before: roleAuditSnapshot(existingRole),
        after: roleAuditSnapshot(reactivated),
      });
      return this.toRoleAssignmentResponse(reactivated);
    }

    // New assignment path: create fresh role assignment
    const roleAssignment = createRoleAssignment(
      context.tenantId,
      userId,
      assignRoleDto.schoolId,
      assignRoleDto.role,
      context.userId,
      {
        departmentId: assignRoleDto.departmentId,
        permissionOverrides: assignRoleDto.permissionOverrides,
        expiresAt: assignRoleDto.expiresAt,
      }
    );

    const g = this.adminGrants(null, () => [this.adminGrant(assignRoleDto.role, context)]);
    roleAssignment.grants = g.grants;
    await this.dynamoDBClient.putItem(client, roleAssignment);

    this.logger.log(`Role assigned: ${userId} -> ${assignRoleDto.role} at school ${assignRoleDto.schoolId}`);
    // P0.15 audit — parent-data-dispute triage relies on knowing who granted
    // what access when. Filter with `{ $.audit.action = "ROLE_ASSIGNED" }`.
    this.logger.log(
      `AUDIT ${JSON.stringify({
        audit: {
          action: 'ROLE_ASSIGNED',
          actor: context.userId,
          tenantId: context.tenantId,
          target: userId,
          schoolId: assignRoleDto.schoolId,
          role: assignRoleDto.role,
          at: new Date().toISOString(),
        },
      })}`,
    );

    await this.peopleAudit.record(context, {
      action: 'ROLE_ASSIGNED',
      ...roleAuditTarget(userId, assignRoleDto.schoolId),
      after: roleAuditSnapshot(roleAssignment),
    });
    return this.toRoleAssignmentResponse(roleAssignment);
  }

  /**
   * Get all roles for a user
   */
  async getUserRoles(
    userId: string,
    context: RequestContext
  ): Promise<UserRolesResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Get user's global role
    const user = await this.dynamoDBClient.getItem<any>(
      client,
      context.tenantId,
      EntityKeyBuilder.user(userId)
    );

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return {
      userId,
      globalRole: user.globalRole,
      schoolRoles: (await this.activeRoleRows(userId, context)).map(r => this.toRoleAssignmentResponse(r)),
    };
  }

  /** The user's active, unexpired role rows. */
  private async activeRoleRows(userId: string, context: RequestContext): Promise<RoleAssignment[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rolesResult = await this.dynamoDBClient.query<RoleAssignment>(
      client,
      context.tenantId,
      `USER#${userId}#ROLE#`,
      'isActive = :isActive',
      { ':isActive': true }
    );
    const now = new Date();
    return rolesResult.items.filter(r => !r.expiresAt || new Date(r.expiresAt) > now);
  }

  /**
   * Check whether the caller holds `resource:action` at ANY active, unexpired
   * school assignment (B3b back-compat for tenant-wide reads like GET /holiday-seeds
   * when legacy callers omit `schoolId`). Queries active role rows directly so it
   * never throws a spurious 404 when no USER# profile row exists.
   */
  async checkPermissionAnySchool(
    resource: string,
    action: any,
    context: RequestContext,
  ): Promise<{ allowed: boolean; schoolId?: string; reason?: string }> {
    const rows = await this.activeRoleRows(context.userId, context);
    for (const row of rows) {
      const check = await this.checkPermission(
        { resource, action, schoolId: row.schoolId },
        context,
      );
      if (check.allowed) {
        return { allowed: true, schoolId: row.schoolId };
      }
    }
    return {
      allowed: false,
      reason: `User lacks ${resource}:${action} at any active school`,
    };
  }

  /**
   * Whose role rows `context` may read for `targetUserId` (CORE-1.B08,
   * SEC-07): everything for TenantAdmin or oneself; otherwise only the schools
   * where the caller holds an active Principal or VicePrincipal role.
   */
  async roleReadScope(
    targetUserId: string,
    context: RequestContext,
  ): Promise<{ all: boolean; leadSchools: Set<string>; callerRole: string }> {
    if (context.globalRole === 'TenantAdmin') return { all: true, leadSchools: new Set(), callerRole: 'TenantAdmin' };
    if (targetUserId === context.userId) return { all: true, leadSchools: new Set(), callerRole: 'Self' };

    const own = await this.activeRoleRows(context.userId, context);
    const leadSchools = new Set(
      own.filter((r) => effectiveSchoolRoles(r).some((x) => x === 'Principal' || x === 'VicePrincipal')).map((r) => r.schoolId),
    );
    const callerRole = leadSchools.size > 0 ? 'Leader' : own[0]?.role ?? 'none';
    return { all: false, leadSchools, callerRole };
  }

  /**
   * Get role for a specific school
   */
  async getRole(
    userId: string,
    schoolId: string,
    context: RequestContext
  ): Promise<RoleAssignmentResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const role = await this.dynamoDBClient.getItem<RoleAssignment>(
      client,
      context.tenantId,
      EntityKeyBuilder.roleAssignment(userId, schoolId)
    );

    if (!role) {
      throw new NotFoundException('Role assignment not found');
    }

    return this.toRoleAssignmentResponse(role);
  }

  /**
   * Update a role assignment
   */
  async updateRole(
    userId: string,
    schoolId: string,
    updateRoleDto: UpdateRoleDto,
    context: RequestContext
  ): Promise<RoleAssignmentResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    const existingRole = await this.dynamoDBClient.getItem<RoleAssignment>(
      client,
      context.tenantId,
      EntityKeyBuilder.roleAssignment(userId, schoolId)
    );

    if (!existingRole) {
      throw new NotFoundException('Role assignment not found');
    }

    // Check permission
    if (context.globalRole !== 'TenantAdmin') {
      const assignerRole = await this.dynamoDBClient.getItem<RoleAssignment>(
        client,
        context.tenantId,
        EntityKeyBuilder.roleAssignment(context.userId, schoolId)
      );

      if (!assignerRole || assignerRole.role !== 'Principal') {
        throw new ForbiddenException('Only TenantAdmin or School Principal can update roles');
      }

      // Escalation prevention on role change
      if (updateRoleDto.role) {
        const assignerSeniority = ROLE_SENIORITY[assignerRole.role] ?? 0;
        const targetSeniority = ROLE_SENIORITY[updateRoleDto.role] ?? 0;
        if (targetSeniority >= assignerSeniority) {
          throw new ForbiddenException(
            `Cannot change role to '${updateRoleDto.role}' — at or above your seniority`
          );
        }
      }
    }

    await this.assertCanDelegate('update', userId, schoolId, context, {
      permissionOverrides: updateRoleDto.permissionOverrides !== undefined,
      reactivation: !existingRole.isActive && updateRoleDto.isActive === true,
      givingRole: givenRole(existingRole, updateRoleDto.role, updateRoleDto.expiresAt),
    });

    // Only TenantAdmin can set Principal role
    if (updateRoleDto.role === 'Principal' && context.globalRole !== 'TenantAdmin') {
      throw new ForbiddenException('Only TenantAdmin can assign Principal role');
    }

    const updates: string[] = [];
    const values: Record<string, any> = {};
    const names: Record<string, string> = {};

    const g = this.adminGrants(existingRole, (gs) => {
      if (updateRoleDto.isActive === false) return [];
      let next = gs;
      if (!existingRole.isActive && updateRoleDto.isActive === true && next.length === 0) {
        next = [this.adminGrant(existingRole.role, context)];
      }
      if (updateRoleDto.role) {
        next = replaceGrants(next, (x) => x.role === existingRole.role, this.adminGrant(updateRoleDto.role, context));
      }
      return next;
    });
    const fromGrants = updateRoleDto.isActive !== false ? rolesFromGrants(g.grants) : null;
    const roleSet = updateRoleDto.role
      ? this.rolesFor(g, this.replacePrimaryRole(existingRole, updateRoleDto.role))
      : fromGrants && (fromGrants.role !== existingRole.role || fromGrants.roles.join(',') !== effectiveSchoolRoles(existingRole).join(','))
        ? fromGrants
        : null;
    if (roleSet) {
      const next = roleSet;
      updates.push('#role = :role', '#roles = :roles', 'gsi3sk = :gsi3sk');
      values[':role'] = next.role;
      values[':roles'] = next.roles;
      values[':gsi3sk'] = GSIKeyBuilder.schoolUserRole(next.role, userId);
      names['#role'] = 'role';
      names['#roles'] = 'roles';
    }

    if (updateRoleDto.departmentId !== undefined) {
      updates.push('departmentId = :departmentId');
      values[':departmentId'] = updateRoleDto.departmentId;
    }

    if (updateRoleDto.permissionOverrides !== undefined) {
      updates.push('permissionOverrides = :permissionOverrides');
      values[':permissionOverrides'] = updateRoleDto.permissionOverrides;
    }

    if (updateRoleDto.isActive !== undefined) {
      updates.push('isActive = :isActive');
      values[':isActive'] = updateRoleDto.isActive;
      if (!updateRoleDto.isActive) {
        updates.push('deactivatedAt = :deactivatedAt', 'deactivatedBy = :deactivatedBy');
        values[':deactivatedAt'] = new Date().toISOString();
        values[':deactivatedBy'] = context.userId;
      }
    }

    const removes: string[] = [];
    if (updateRoleDto.expiresAt === null) {
      if (existingRole.expiresAt) removes.push('expiresAt');
    } else if (updateRoleDto.expiresAt !== undefined) {
      updates.push('expiresAt = :expiresAt');
      values[':expiresAt'] = updateRoleDto.expiresAt;
    }

    if (updates.length > 0 || removes.length > 0 || !sameGrants(existingRole.grants, g.grants)) {
      updates.push('grants = :grants');
      values[':grants'] = g.grants;
    }

    if (updates.length === 0 && removes.length === 0) {
      return this.toRoleAssignmentResponse(existingRole);
    }

    updates.push('updatedAt = :updatedAt', 'updatedBy = :updatedBy', '#version = #version + :inc');
    values[':updatedAt'] = new Date().toISOString();
    values[':updatedBy'] = context.userId;
    values[':inc'] = 1;
    names['#version'] = 'version';

    // CORE-13.B02 (DATA-08) — with `versionCheck` on, only over the version read above.
    const guard = await versionGuardIfOn('identity', existingRole);
    const updatedRole = await this.dynamoDBClient.updateItem<RoleAssignment>(
      client,
      context.tenantId,
      EntityKeyBuilder.roleAssignment(userId, schoolId),
      `SET ${updates.join(', ')}${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`,
      { ...values, ...guard?.values },
      withGuard(undefined, guard),
      names
    ).catch((err: unknown) => versionConflictOr(err, guard));

    this.logger.log(`Role updated: ${userId} at school ${schoolId}`);

    await this.peopleAudit.record(context, {
      action: 'ROLE_UPDATED',
      ...roleAuditTarget(userId, schoolId),
      before: roleAuditSnapshot(existingRole),
      after: roleAuditSnapshot(updatedRole),
    });

    return this.toRoleAssignmentResponse(updatedRole);
  }

  /**
   * Change a user's school role in-place (same SK, atomic update)
   */
  async changeRole(
    userId: string,
    schoolId: string,
    changeDto: ChangeSchoolRoleDto,
    context: RequestContext
  ): Promise<RoleAssignmentResponseDto> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Get existing role — must be active
    const existingRole = await this.dynamoDBClient.getItem<RoleAssignment>(
      client,
      context.tenantId,
      EntityKeyBuilder.roleAssignment(userId, schoolId)
    );

    if (!existingRole || !existingRole.isActive) {
      throw new NotFoundException('No active role assignment found for this user at this school');
    }

    // Same role check
    if (effectiveSchoolRoles(existingRole).includes(changeDto.newRole)) {
      throw new ConflictException(`User already has role '${changeDto.newRole}' at this school`);
    }

    // Authorization: TenantAdmin or Principal with escalation prevention
    if (context.globalRole !== 'TenantAdmin') {
      const assignerRole = await this.dynamoDBClient.getItem<RoleAssignment>(
        client,
        context.tenantId,
        EntityKeyBuilder.roleAssignment(context.userId, schoolId)
      );

      if (!assignerRole || assignerRole.role !== 'Principal') {
        throw new ForbiddenException('Only TenantAdmin or School Principal can change roles');
      }

      const assignerSeniority = ROLE_SENIORITY[assignerRole.role] ?? 0;
      const targetSeniority = ROLE_SENIORITY[changeDto.newRole] ?? 0;
      if (targetSeniority >= assignerSeniority) {
        throw new ForbiddenException(
          `Cannot change role to '${changeDto.newRole}' — at or above your seniority`
        );
      }
    }

    await this.assertCanDelegate('change', userId, schoolId, context, {
      givingRole: givenRole(existingRole, changeDto.newRole, changeDto.expiresAt || null),
    });

    // Only TenantAdmin can assign Principal
    if (changeDto.newRole === 'Principal' && context.globalRole !== 'TenantAdmin') {
      throw new ForbiddenException('Only TenantAdmin can assign Principal role');
    }

    const now = new Date().toISOString();
    const previousRole = existingRole.role;
    const g = this.adminGrants(existingRole, (gs) =>
      replaceGrants(gs, (x) => x.role === existingRole.role, this.adminGrant(changeDto.newRole, context)),
    );
    const next = this.rolesFor(g, this.replacePrimaryRole(existingRole, changeDto.newRole));

    // Atomic update: same SK, swap role, preserve history
    const updatedRole = await this.dynamoDBClient.updateItem<RoleAssignment>(
      client,
      context.tenantId,
      EntityKeyBuilder.roleAssignment(userId, schoolId),
      'SET #role = :role, #roles = :roles, previousRole = :previousRole, previousRoleDeactivatedAt = :now, ' +
      'assignedAt = :now, assignedBy = :assignedBy, ' +
      'departmentId = :departmentId, permissionOverrides = :permissionOverrides, expiresAt = :expiresAt, ' +
      'gsi3sk = :gsi3sk, ' +
      'updatedAt = :now, updatedBy = :updatedBy, #version = #version + :inc' +
      ', grants = :grants',
      {
        ':role': next.role,
        ':roles': next.roles,
        ':previousRole': previousRole,
        ':now': now,
        ':assignedBy': context.userId,
        ':departmentId': changeDto.departmentId || null,
        ':permissionOverrides': changeDto.permissionOverrides || null,
        ':expiresAt': changeDto.expiresAt || null,
        ':gsi3sk': GSIKeyBuilder.schoolUserRole(next.role, userId),
        ':updatedBy': context.userId,
        ':inc': 1,
        ':true': true,
        ':grants': g.grants,
      },
      'isActive = :true',
      { '#role': 'role', '#roles': 'roles', '#version': 'version' }
    );

    // Publish event (non-blocking)
    this.eventsService.publishSchoolRoleChanged(
      context.tenantId,
      userId,
      schoolId,
      previousRole,
      changeDto.newRole,
      context.userId
    ).catch(err => this.logger.error('Failed to publish SchoolRoleChanged event', err));

    this.logger.log(
      `Role changed: ${userId} at school ${schoolId}: ${previousRole} → ${changeDto.newRole}`
    );

    await this.peopleAudit.record(context, {
      action: 'ROLE_CHANGED',
      ...roleAuditTarget(userId, schoolId),
      before: roleAuditSnapshot(existingRole),
      after: roleAuditSnapshot(updatedRole),
    });

    return this.toRoleAssignmentResponse(updatedRole);
  }

  /**
   * Deactivate a role
   */
  async deactivateRole(
    userId: string,
    schoolId: string,
    deactivateDto: DeactivateRoleDto,
    context: RequestContext
  ): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Check permission
    if (context.globalRole !== 'TenantAdmin') {
      const assignerRole = await this.dynamoDBClient.getItem<RoleAssignment>(
        client,
        context.tenantId,
        EntityKeyBuilder.roleAssignment(context.userId, schoolId)
      );

      if (!assignerRole || assignerRole.role !== 'Principal') {
        throw new ForbiddenException('Only TenantAdmin or School Principal can deactivate roles');
      }
    }
    await this.assertCanDelegate('deactivate', userId, schoolId, context);

    // An admin's deactivation ends every grant at the school.
    const before = await this.dynamoDBClient.getItem<RoleAssignment>(client, context.tenantId, EntityKeyBuilder.roleAssignment(userId, schoolId));
    let after: RoleAssignment;
    try {
      after = await this.dynamoDBClient.updateItem<RoleAssignment>(
        client,
        context.tenantId,
        EntityKeyBuilder.roleAssignment(userId, schoolId),
        'SET isActive = :isActive, deactivatedAt = :deactivatedAt, deactivatedBy = :deactivatedBy, deactivationReason = :reason, updatedAt = :updatedAt' +
          ', grants = :grants',
        {
          ':isActive': false,
          ':deactivatedAt': new Date().toISOString(),
          ':deactivatedBy': context.userId,
          ':reason': deactivateDto.reason,
          ':updatedAt': new Date().toISOString(),
          ':grants': [],
        },
        // An UpdateItem on a missing key creates the item: without this, deactivating a
        // role the user never had wrote a phantom row of nothing but deactivation fields (DATA-03).
        'attribute_exists(entityKey)',
      );
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') {
        throw new NotFoundException('Role assignment not found');
      }
      throw err;
    }

    this.logger.log(`Role deactivated: ${userId} at school ${schoolId}`);
    await this.peopleAudit.record(context, {
      action: 'ROLE_DEACTIVATED',
      ...roleAuditTarget(userId, schoolId),
      before: roleAuditSnapshot(before),
      after: roleAuditSnapshot(after),
      reason: deactivateDto.reason,
    });
  }

  /**
   * CORE-3.B04 (SEC-03, POL-11 recommended default). The role writes above check only that a non-TenantAdmin caller
   * has a Principal row at the school and that the new role is junior. They do
   * not check that the Principal row is active and unexpired, that the target is
   * not the caller, that the target's current roles are junior to the caller
   * (a peer Principal could be changed or deactivated), or that reactivation and
   * permission overrides stay with TenantAdmin. Any of those refuses
   * DELEGATION_DENIED with the reason.
   */
  private async assertCanDelegate(
    action: 'assign' | 'update' | 'change' | 'deactivate',
    targetUserId: string,
    schoolId: string,
    context: RequestContext,
    opts: { permissionOverrides?: boolean; reactivation?: boolean; givingRole?: RoleAssignment['role'] } = {},
  ): Promise<void> {
    if (context.globalRole === 'TenantAdmin') return;

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const [assigner, target] = await Promise.all([
      this.dynamoDBClient.getItem<RoleAssignment>(client, context.tenantId, EntityKeyBuilder.roleAssignment(context.userId, schoolId)),
      this.dynamoDBClient.getItem<RoleAssignment>(client, context.tenantId, EntityKeyBuilder.roleAssignment(targetUserId, schoolId)),
    ]);
    const now = new Date();
    const assignerSeniority = assigner ? Math.max(...effectiveSchoolRoles(assigner).map((r) => ROLE_SENIORITY[r] ?? 0)) : 0;

    let reason: string | undefined;
    if (!assigner || !assigner.isActive || (assigner.expiresAt && new Date(assigner.expiresAt) <= now)) {
      reason = 'ASSIGNER_NOT_ACTIVE';
    } else if (targetUserId === context.userId) {
      reason = 'SELF_MUTATION';
    } else if (target?.isActive && effectiveSchoolRoles(target).some((r) => (ROLE_SENIORITY[r] ?? 0) >= assignerSeniority)) {
      reason = 'TARGET_NOT_JUNIOR';
    } else if (opts.reactivation || (action === 'assign' && target && !target.isActive)) {
      reason = 'REACTIVATION_ADMIN_ONLY';
    } else if (opts.permissionOverrides) {
      reason = 'OVERRIDES_ADMIN_ONLY';
    } else if (opts.givingRole && handlesMoney(opts.givingRole)) {
      reason = 'MONEY_ROLE_ADMIN_ONLY';
    }
    if (!reason) return;

    this.logger.warn(`role ${action} refused: reason=${reason} assigner=${context.userId} target=${targetUserId} schoolId=${schoolId}`);
    recordIamFailure('DelegationDenied', 'identity', { action, reason });
    throw new ForbiddenException({ code: 'DELEGATION_DENIED', reason, message: `Role ${action} not allowed: ${reason}` });
  }

  /**
   * Check if user has permission for an action
   */
  async checkPermission(
    checkPermissionDto: CheckPermissionDto,
    context: RequestContext
  ): Promise<CheckPermissionResponseDto> {
    // R4B-8 — an archived school refuses every write, TenantAdmin's included.
    // Checked first, so any other answer for a write also says "not archived";
    // the academics and finance guards rely on that.
    if (checkPermissionDto.schoolId && !isReadAction(checkPermissionDto.action)) {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      const school = await this.dynamoDBClient.getItem<{ status?: string }>(
        client,
        context.tenantId,
        EntityKeyBuilder.school(checkPermissionDto.schoolId),
      );
      if (school?.status === 'archived') {
        return { allowed: false, reason: SCHOOL_ARCHIVED };
      }
    }

    // TenantAdmin has full access
    if (context.globalRole === 'TenantAdmin') {
      return { allowed: true };
    }

    // If no school specified, deny
    if (!checkPermissionDto.schoolId) {
      return { 
        allowed: false, 
        reason: 'School context required for permission check' 
      };
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Get user's role at the school
    const role = await this.dynamoDBClient.getItem<RoleAssignment>(
      client,
      context.tenantId,
      EntityKeyBuilder.roleAssignment(context.userId, checkPermissionDto.schoolId)
    );

    if (!role || !role.isActive) {
      return { 
        allowed: false, 
        reason: 'No active role at this school' 
      };
    }

    // Check role expiration
    if (role.expiresAt && new Date(role.expiresAt) < new Date()) {
      return { 
        allowed: false, 
        reason: 'Role has expired' 
      };
    }

    const answers = await schoolAnswers(this.dynamoDBClient, client, context, checkPermissionDto.schoolId);
    if (checkPermissionDto.resource === SCHOOL_NOTICES) return noticesAllowed(role, answers);
    const answered = withSchoolAnswers(role, answers);

    // Check permission overrides first (deny-wins: any deny beats all allows)
    if (answered.permissionOverrides) {
      const matching = answered.permissionOverrides.filter(
        o => matchesPermission(`${o.resource}:${o.action}`, checkPermissionDto.resource, checkPermissionDto.action)
      );
      if (matching.some(o => o.effect === 'deny')) {
        return { allowed: false, reason: 'Permission explicitly denied' };
      }
      if (matching.some(o => o.effect === 'allow')) {
        return { allowed: true };
      }
    }

    // P0.14 multi-role: union DEFAULT_ROLE_PERMISSIONS across every role in
    // `roles[]`. Falls back to just `role` for legacy rows that haven't been
    // written with the array yet. An allow in ANY role grants access.
    const activeRoles = effectiveSchoolRoles(role);
    const defaultPerms = activeRoles.flatMap((r) => DEFAULT_ROLE_PERMISSIONS[r] || []);
    const allowed = defaultPerms.some(perm =>
      matchesPermission(perm, checkPermissionDto.resource, checkPermissionDto.action)
    );

    return {
      allowed,
      reason: allowed ? undefined : `Permission not granted for roles [${activeRoles.join(', ')}]`,
    };
  }

  /**
   * Get all resolved permissions for a user across all school roles
   */
  async getUserPermissions(
    userId: string,
    context: RequestContext
  ): Promise<UserPermissionsResponseDto> {
    // TenantAdmin has full access — no need to resolve per-school
    if (context.globalRole === 'TenantAdmin') {
      return {
        userId,
        globalRole: context.globalRole,
        isFullAccess: true,
        schools: [],
        schoolPermissions: [],
      };
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // Query all active roles
    const rolesResult = await this.dynamoDBClient.query<RoleAssignment>(
      client,
      context.tenantId,
      `USER#${userId}#ROLE#`,
      'isActive = :isActive',
      { ':isActive': true }
    );

    // Filter expired roles (read-side)
    const now = new Date();
    const activeRoles = rolesResult.items.filter(
      r => !r.expiresAt || new Date(r.expiresAt) > now
    );

    // CORE-4.B06 (DATA-11): every role held at the school and what they allow
    // together. `schoolPermissions` (primary role only) stays one release.
    const lock = await this.dynamoDBClient.getItem<{ mode?: string }>(client, context.tenantId, accessLockKey(userId));
    const readOnly = lock?.mode === 'read-only';
    const answeredRoles = await Promise.all(activeRoles.map(async (row) =>
      withSchoolAnswers(row, await schoolAnswers(this.dynamoDBClient, client, context, row.schoolId))));
    const schools = answeredRoles.map((row) => ({
      schoolId: row.schoolId,
      roles: [...effectiveSchoolRoles(row)].sort((a, b) => (ROLE_SENIORITY[b] ?? 0) - (ROLE_SENIORITY[a] ?? 0)),
      permissions: resolveRowPermissions(row),
      ...((readOnly || row.readOnly === true) && { readOnly: true }),
    }));

    const schoolPermissions = answeredRoles.map(role => ({
      schoolId: role.schoolId,
      role: role.role,
      departmentId: role.departmentId,
      defaultPermissions: DEFAULT_ROLE_PERMISSIONS[role.role] || [],
      overrides: (role.permissionOverrides || []).map(o => ({
        resource: o.resource,
        action: o.action,
        effect: o.effect,
      })),
    }));

    return {
      userId,
      globalRole: context.globalRole,
      isFullAccess: false,
      ...(readOnly && { readOnly: true }),
      schools,
      schoolPermissions,
    };
  }

  /**
   * Cleanup expired role assignments by deactivating them.
   * Scans all active ROLE_ASSIGNMENT entities and deactivates any with past expiresAt.
   */
  async cleanupExpiredRoles(
    context: RequestContext
  ): Promise<{ deactivatedCount: number; scannedCount: number }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

    // CORE-13.B01 (DATA-05) — every page: the USER# prefix also holds PREFS,
    // LOGIN_HISTORY and session rows, so one page truncates a large tenant.
    const activeRoles = await queryEveryPage<RoleAssignment>(
      this.dynamoDBClient, client, context.tenantId, 'USER#',
      'entityType = :type AND isActive = :isActive', { ':type': 'ROLE_ASSIGNMENT', ':isActive': true },
    );

    const now = new Date();
    let deactivatedCount = 0;
    const nowIso = now.toISOString();

    for (const role of activeRoles) {
      if (role.expiresAt && new Date(role.expiresAt) < now) {
        const expired = await this.dynamoDBClient.updateItem<RoleAssignment>(
          client,
          context.tenantId,
          EntityKeyBuilder.roleAssignment(role.userId, role.schoolId),
          'SET isActive = :isActive, deactivatedAt = :deactivatedAt, deactivatedBy = :deactivatedBy, deactivationReason = :reason, updatedAt = :updatedAt' +
            ', grants = :grants',
          {
            ':isActive': false,
            ':deactivatedAt': nowIso,
            ':deactivatedBy': 'SYSTEM_CLEANUP',
            ':reason': 'expired',
            ':updatedAt': nowIso,
            ':grants': [],
          }
        );
        await this.peopleAudit.record(context, {
          action: 'ROLE_EXPIRED',
          ...roleAuditTarget(role.userId, role.schoolId),
          before: roleAuditSnapshot(role),
          after: roleAuditSnapshot(expired),
          reason: 'expired',
          actorKind: 'system',
          actorUserId: 'SYSTEM_CLEANUP',
        });
        deactivatedCount++;
      }
    }

    this.logger.log(`Expired role cleanup: ${deactivatedCount} deactivated out of ${activeRoles.length} scanned`);

    return {
      deactivatedCount,
      scannedCount: activeRoles.length,
    };
  }

  /**
   * CORE-4.B03 — the grants an admin write leaves. Admin grants carry
   * `source: 'admin'`; an admin role change replaces the old primary role's
   * grants, whatever their source.
   */
  private adminGrants(
    existing: RoleAssignment | null | undefined,
    change: (grants: RoleGrant[]) => RoleGrant[],
  ): { grants: RoleGrant[] } {
    return { grants: change(liveGrants(existing)) };
  }

  private adminGrant(role: SchoolRole, context: RequestContext): RoleGrant {
    return { role, source: 'admin', grantedBy: context.userId, grantedAt: new Date().toISOString() };
  }

  /** The roles the grants give; `old` only when no grant remains. */
  private rolesFor(
    g: { grants: RoleGrant[] },
    old: { role: SchoolRole; roles: SchoolRole[] },
  ): { role: SchoolRole; roles: SchoolRole[] } {
    return rolesFromGrants(g.grants) ?? old;
  }

  /**
   * The row after `newRole` replaces its primary role. Other roles the user
   * holds at the school stay; the primary is the most senior of the result,
   * ties going to `newRole`.
   */
  private replacePrimaryRole(
    existing: Pick<RoleAssignment, 'role' | 'roles'>,
    newRole: SchoolRole,
  ): { role: SchoolRole; roles: SchoolRole[] } {
    const others = effectiveSchoolRoles(existing).filter((r) => r !== existing.role);
    const roles = others.includes(newRole) ? others : [...others, newRole];
    const role = roles.reduce(
      (best, cur) => ((ROLE_SENIORITY[cur] ?? 0) > (ROLE_SENIORITY[best] ?? 0) ? cur : best),
      newRole,
    );
    return { role, roles };
  }

  /**
   * Convert role assignment to response DTO
   */
  private toRoleAssignmentResponse(role: RoleAssignment): RoleAssignmentResponseDto {
    return {
      userId: role.userId,
      schoolId: role.schoolId,
      role: role.role,
      roles: effectiveSchoolRoles(role),
      grants: effectiveGrants(role),
      departmentId: role.departmentId,
      permissionOverrides: role.permissionOverrides?.map(o => ({
        resource: o.resource,
        action: o.action,
        effect: o.effect,
      })),
      isActive: role.isActive,
      assignedAt: role.assignedAt,
      assignedBy: role.assignedBy,
      expiresAt: role.expiresAt,
    };
  }
}

