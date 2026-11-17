/**
 * Role Sync Service
 *
 * Bridges Staff Assignments (Ed-Fi) → ABAC Role Assignments.
 * Writes RoleAssignment entities directly via DynamoDBClientService,
 * bypassing RolesService authorization checks for internal system calls.
 *
 * All methods are idempotent and use graceful degradation (log errors
 * but don't throw) so that staff operations never fail due to role sync issues.
 */

import { Injectable, Logger } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { flag } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import {
  RoleAssignment,
  RoleGrant,
  STAFF_SCHOOL_ROLES,
  createRoleAssignment,
  effectiveGrants,
  effectiveSchoolRoles,
  replaceGrants,
  rolesFromGrants,
  sameGrants,
} from '../common/entities/role-assignment.entity';
import {
  EntityKeyBuilder,
  GSIKeyBuilder,
  RequestContext,
  SchoolRole,
} from '../common/entities/base.entity';
import { EmploymentStatus, Staff, StaffRole } from '../common/entities/staff.entity';
import { staffRoleToSchoolRole } from '../common/utils/role-mapper';
import { PeopleAuditService, roleAuditSnapshot, roleAuditTarget, type PeopleAuditEvent } from '../common/services/people-audit.service';

/** What a write saw before it ran, so the audit row can show before/after. */
interface WriteCapture {
  client?: DynamoDBDocumentClient;
  userId?: string;
  schoolId?: string;
  existing?: RoleAssignment | null;
}

const BACKFILL_EMPLOYMENT_STATUSES: ReadonlySet<EmploymentStatus> = new Set(['active', 'on_leave']);

/**
 * Flag `grantsWrite` (identity; CORE-4.B02, LC-05):
 * - `off` — today's writes; `grants[]` is not touched.
 * - `dual` — today's writes, and `grants[]` is kept current beside them.
 * - `on` — `role` / `roles[]` are derived from the active grants, so ending
 *   one source (a staff assignment) leaves the others (a guardian's Parent).
 * Roll back `on → dual`, never `off`: `off` stops keeping grants current.
 */
export type GrantsMode = 'off' | 'dual' | 'on';
export async function grantsMode(): Promise<GrantsMode> {
  const mode = await flag('identity', 'grantsWrite');
  return mode === 'dual' || mode === 'on' ? mode : 'off';
}

/**
 * The grants a row holds now. An inactive row holds only what was stored on
 * it (a row deactivated in `dual` keeps its remaining grants); it never reads
 * as legacy grants, which would revive the role it was deactivated with.
 */
export function liveGrants(existing: RoleAssignment | null | undefined): RoleGrant[] {
  if (!existing) return [];
  return existing.isActive ? effectiveGrants(existing) : existing.grants ?? [];
}

/** A staff sync owns the row's staff grants and any legacy grant of a staff role. */
export const isStaffOwned = (g: RoleGrant): boolean =>
  g.source === 'staff' || (g.source === 'legacy' && STAFF_SCHOOL_ROLES.has(g.role));

/** Ending a staff assignment or employment ends every staff role, whatever granted it. */
export const isStaffRole = (g: RoleGrant): boolean => STAFF_SCHOOL_ROLES.has(g.role);

@Injectable()
export class RoleSyncService {
  private readonly logger = new Logger(RoleSyncService.name);

  /** CORE-4.B11 — one people audit row per role-sync change. */
  readonly peopleAudit: PeopleAuditService;

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
  ) {
    this.peopleAudit = new PeopleAuditService(dynamoDBClient);
  }

  /**
   * Create or reactivate a RoleAssignment for a user at a school.
   *
   * Idempotent behavior:
   * - Active assignment with same role → no-op
   * - Active assignment with different role → updates role in-place
   * - Inactive assignment → reactivates with the new role
   * - No assignment → creates a new one
   */
  async syncRoleAssignment(
    userId: string,
    schoolId: string,
    staffRole: StaffRole,
    context: RequestContext,
    staffId?: string,
  ): Promise<void> {
    const seen: WriteCapture = {};
    await this.writeStaffSync(userId, schoolId, staffRole, context, staffId, seen);
    await this.recordIfChanged(seen, context, { action: 'ROLE_SYNCED_FROM_STAFF', subject: staffId ? { staffId } : {} });
  }

  private async writeStaffSync(
    userId: string,
    schoolId: string,
    staffRole: StaffRole,
    context: RequestContext,
    staffId: string | undefined,
    seen: WriteCapture,
  ): Promise<void> {
    try {
      const schoolRole = staffRoleToSchoolRole(staffRole);
      const mode = await grantsMode();
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

      const existing = await this.dynamoDBClient.getItem<RoleAssignment>(
        client,
        context.tenantId,
        EntityKeyBuilder.roleAssignment(userId, schoolId),
      );
      Object.assign(seen, { client, userId, schoolId, existing });

      const grants = mode === 'off'
        ? undefined
        : replaceGrants(liveGrants(existing), isStaffOwned, {
            role: schoolRole,
            source: 'staff',
            ...(staffId && { sourceId: staffId }),
            grantedBy: context.userId,
            grantedAt: new Date().toISOString(),
          });
      if (mode === 'on') {
        await this.writeFromGrants(client, userId, schoolId, existing, grants!, context, 'staff_sync');
        return;
      }

      if (existing && existing.isActive) {
        if (existing.role === schoolRole) {
          if (grants && !sameGrants(existing.grants, grants)) await this.storeGrants(client, userId, schoolId, grants, context);
          this.logger.debug(`Role assignment already active: ${userId} → ${schoolRole} at ${schoolId}`);
          return;
        }

        // Active with different role → update in-place
        const now = new Date().toISOString();
        await this.dynamoDBClient.updateItem(
          client,
          context.tenantId,
          EntityKeyBuilder.roleAssignment(userId, schoolId),
          'SET #role = :role, previousRole = :previousRole, ' +
          'gsi3sk = :gsi3sk, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = #version + :inc' +
          (grants ? ', grants = :grants' : ''),
          {
            ':role': schoolRole,
            ':previousRole': existing.role,
            ':gsi3sk': GSIKeyBuilder.schoolUserRole(schoolRole, userId),
            ':updatedAt': now,
            ':updatedBy': context.userId,
            ':inc': 1,
            ...(grants && { ':grants': grants }),
          },
          undefined,
          { '#role': 'role', '#version': 'version' },
        );
        this.logger.log(`Role assignment updated: ${userId} → ${schoolRole} (was ${existing.role}) at ${schoolId}`);
        return;
      }

      if (existing && !existing.isActive) {
        // Inactive → reactivate
        const now = new Date().toISOString();
        await this.dynamoDBClient.updateItem(
          client,
          context.tenantId,
          EntityKeyBuilder.roleAssignment(userId, schoolId),
          'SET #role = :role, isActive = :isActive, assignedAt = :assignedAt, assignedBy = :assignedBy, ' +
          'reactivatedAt = :reactivatedAt, reactivatedFrom = :reactivatedFrom, ' +
          'deactivatedAt = :nullVal, deactivatedBy = :nullVal, deactivationReason = :nullVal, ' +
          'gsi3pk = :gsi3pk, gsi3sk = :gsi3sk, ' +
          'updatedAt = :updatedAt, updatedBy = :updatedBy, #version = #version + :inc' +
          (grants ? ', grants = :grants' : ''),
          {
            ':role': schoolRole,
            ':isActive': true,
            ':assignedAt': now,
            ':assignedBy': context.userId,
            ':reactivatedAt': now,
            ':reactivatedFrom': existing.role,
            ':nullVal': null,
            ':gsi3pk': GSIKeyBuilder.schoolUsers(context.tenantId, schoolId),
            ':gsi3sk': GSIKeyBuilder.schoolUserRole(schoolRole, userId),
            ':updatedAt': now,
            ':updatedBy': context.userId,
            ':inc': 1,
            ...(grants && { ':grants': grants }),
          },
          undefined,
          { '#role': 'role', '#version': 'version' },
        );
        this.logger.log(`Role assignment reactivated: ${userId} → ${schoolRole} at ${schoolId}`);
        return;
      }

      // New assignment
      const roleAssignment = createRoleAssignment(
        context.tenantId,
        userId,
        schoolId,
        schoolRole,
        context.userId,
      );
      if (grants) roleAssignment.grants = grants;
      await this.dynamoDBClient.putItem(client, roleAssignment);
      this.logger.log(`Role assignment created: ${userId} → ${schoolRole} at ${schoolId}`);
    } catch (error: any) {
      this.logger.error(
        `Failed to sync role assignment for user ${userId} at school ${schoolId}: ${error.message}`,
        error.stack,
      );
    }
  }

  /**
   * Assign a SchoolRole directly (no StaffRole mapping).
   * Used for non-staff roles like Parent and Student.
   *
   * CORE-4.B04 — under flag `grantsWrite` a Parent grant has
   * `source: 'guardian'` and a Student grant `source: 'student'`, with the
   * student id as `sourceId`. A guardian holds one grant per child at the
   * school; a student row holds one Student grant. Either replaces a legacy
   * grant of the same role. At `on`, a Teacher granted parent access keeps
   * Teacher.
   */
  async assignSchoolRole(
    userId: string,
    schoolId: string,
    schoolRole: SchoolRole,
    context: RequestContext,
    studentId?: string,
  ): Promise<void> {
    const seen: WriteCapture = {};
    await this.writeSchoolRole(userId, schoolId, schoolRole, context, studentId, seen);
    await this.recordIfChanged(seen, context, {
      action: schoolRole === 'Parent' ? 'ROLE_GRANTED_GUARDIAN' : schoolRole === 'Student' ? 'ROLE_GRANTED_STUDENT' : 'ROLE_GRANTED',
      subject: studentId ? { studentId } : {},
    });
  }

  private async writeSchoolRole(
    userId: string,
    schoolId: string,
    schoolRole: SchoolRole,
    context: RequestContext,
    studentId: string | undefined,
    seen: WriteCapture,
  ): Promise<void> {
    try {
      const mode = await grantsMode();
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

      const existing = await this.dynamoDBClient.getItem<RoleAssignment>(
        client,
        context.tenantId,
        EntityKeyBuilder.roleAssignment(userId, schoolId),
      );
      Object.assign(seen, { client, userId, schoolId, existing });

      const source: RoleGrant['source'] = schoolRole === 'Parent' ? 'guardian' : schoolRole === 'Student' ? 'student' : 'admin';
      const grants = mode === 'off'
        ? undefined
        : replaceGrants(
            liveGrants(existing),
            (g) => (g.source === 'legacy' && g.role === schoolRole) || (source === 'student' && g.source === 'student'),
            {
              role: schoolRole,
              source,
              ...(studentId && { sourceId: studentId }),
              grantedBy: context.userId,
              grantedAt: new Date().toISOString(),
            },
          );
      if (mode === 'on') {
        await this.writeFromGrants(client, userId, schoolId, existing, grants!, context, `${source}_grant`);
        return;
      }

      if (existing && existing.isActive) {
        if (existing.role === schoolRole) {
          if (grants && !sameGrants(existing.grants, grants)) await this.storeGrants(client, userId, schoolId, grants, context);
          this.logger.debug(`Role assignment already active: ${userId} → ${schoolRole} at ${schoolId}`);
          return;
        }

        const now = new Date().toISOString();
        await this.dynamoDBClient.updateItem(
          client,
          context.tenantId,
          EntityKeyBuilder.roleAssignment(userId, schoolId),
          'SET #role = :role, previousRole = :previousRole, ' +
          'gsi3sk = :gsi3sk, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = #version + :inc' +
          (grants ? ', grants = :grants' : ''),
          {
            ':role': schoolRole,
            ':previousRole': existing.role,
            ':gsi3sk': GSIKeyBuilder.schoolUserRole(schoolRole, userId),
            ':updatedAt': now,
            ':updatedBy': context.userId,
            ':inc': 1,
            ...(grants && { ':grants': grants }),
          },
          undefined,
          { '#role': 'role', '#version': 'version' },
        );
        this.logger.log(`Role assignment updated: ${userId} → ${schoolRole} (was ${existing.role}) at ${schoolId}`);
        return;
      }

      if (existing && !existing.isActive) {
        const now = new Date().toISOString();
        await this.dynamoDBClient.updateItem(
          client,
          context.tenantId,
          EntityKeyBuilder.roleAssignment(userId, schoolId),
          'SET #role = :role, isActive = :isActive, assignedAt = :assignedAt, assignedBy = :assignedBy, ' +
          'reactivatedAt = :reactivatedAt, reactivatedFrom = :reactivatedFrom, ' +
          'deactivatedAt = :nullVal, deactivatedBy = :nullVal, deactivationReason = :nullVal, ' +
          'gsi3pk = :gsi3pk, gsi3sk = :gsi3sk, ' +
          'updatedAt = :updatedAt, updatedBy = :updatedBy, #version = #version + :inc' +
          (grants ? ', grants = :grants' : ''),
          {
            ':role': schoolRole,
            ':isActive': true,
            ':assignedAt': now,
            ':assignedBy': context.userId,
            ':reactivatedAt': now,
            ':reactivatedFrom': existing.role,
            ':nullVal': null,
            ':gsi3pk': GSIKeyBuilder.schoolUsers(context.tenantId, schoolId),
            ':gsi3sk': GSIKeyBuilder.schoolUserRole(schoolRole, userId),
            ':updatedAt': now,
            ':updatedBy': context.userId,
            ':inc': 1,
            ...(grants && { ':grants': grants }),
          },
          undefined,
          { '#role': 'role', '#version': 'version' },
        );
        this.logger.log(`Role assignment reactivated: ${userId} → ${schoolRole} at ${schoolId}`);
        return;
      }

      const roleAssignment = createRoleAssignment(
        context.tenantId,
        userId,
        schoolId,
        schoolRole,
        context.userId,
      );
      if (grants) roleAssignment.grants = grants;
      await this.dynamoDBClient.putItem(client, roleAssignment);
      this.logger.log(`Role assignment created: ${userId} → ${schoolRole} at ${schoolId}`);
    } catch (error: any) {
      this.logger.error(
        `Failed to assign school role for user ${userId} at school ${schoolId}: ${error.message}`,
        error.stack,
      );
    }
  }

  /**
   * Deactivate a RoleAssignment for a user at a specific school.
   * No-op if no active assignment exists.
   */
  async deactivateRoleAssignment(
    userId: string,
    schoolId: string,
    reason: string,
    context: RequestContext,
  ): Promise<void> {
    try {
      const mode = await grantsMode();
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

      const existing = await this.dynamoDBClient.getItem<RoleAssignment>(
        client,
        context.tenantId,
        EntityKeyBuilder.roleAssignment(userId, schoolId),
      );

      if (!existing || !existing.isActive) {
        this.logger.debug(`No active role assignment to deactivate: ${userId} at ${schoolId}`);
        return;
      }
      await this.endStaffRoles(client, existing, mode, reason, context);
    } catch (error: any) {
      this.logger.error(
        `Failed to deactivate role assignment for user ${userId} at school ${schoolId}: ${error.message}`,
        error.stack,
      );
    }
  }

  /**
   * Deactivate ALL active RoleAssignments for a user.
   * Used when staff employment is terminated/retired/resigned.
   */
  async deactivateAllRoleAssignments(
    userId: string,
    reason: string,
    context: RequestContext,
  ): Promise<void> {
    try {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

      const rolesResult = await this.dynamoDBClient.query<RoleAssignment>(
        client,
        context.tenantId,
        `USER#${userId}#ROLE#`,
        'isActive = :isActive',
        { ':isActive': true },
      );

      if (rolesResult.items.length === 0) {
        this.logger.debug(`No active role assignments to deactivate for user ${userId}`);
        return;
      }

      const mode = await grantsMode();
      for (const role of rolesResult.items) {
        await this.endStaffRoles(client, role, mode, reason, context);
      }

      this.logger.log(`Deactivated ${rolesResult.items.length} role assignment(s) for user ${userId} (reason: ${reason})`);
    } catch (error: any) {
      this.logger.error(
        `Failed to deactivate all role assignments for user ${userId}: ${error.message}`,
        error.stack,
      );
    }
  }

  /**
   * CORE-5.B15 (LC-14) — a guardian link to `studentId` at this school was
   * deleted. The guardian grant for that child goes; when no linked child
   * remains at the school (`remainingAtSchool` = 0) every guardian grant and a
   * legacy Parent grant go too, and the row deactivates if nothing else is
   * granted. A grant issued after `unlinkedAt` (a re-link racing the event)
   * is kept. Under `grantsWrite` off or dual, a row whose only role is Parent
   * deactivates once no linked child remains.
   */
  async endGuardianGrant(
    userId: string,
    schoolId: string,
    studentId: string,
    remainingAtSchool: number,
    unlinkedAt: string,
    context: RequestContext,
  ): Promise<'removed' | 'kept' | 'none'> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.dynamoDBClient.getItem<RoleAssignment>(client, context.tenantId, EntityKeyBuilder.roleAssignment(userId, schoolId));
    if (!existing || !existing.isActive) return 'none';
    const dropAll = remainingAtSchool === 0;
    const ends = (g: RoleGrant) =>
      (!g.grantedAt || g.grantedAt <= unlinkedAt)
      && ((g.source === 'guardian' && (dropAll || g.sourceId === studentId)) || (dropAll && g.source === 'legacy' && g.role === 'Parent'));
    const before = liveGrants(existing);
    const grants = replaceGrants(before, ends);
    const mode = await grantsMode();
    const reason = 'guardian unlinked';

    if (mode === 'on') {
      if (sameGrants(before, grants)) return 'none';
      await this.writeFromGrants(client, userId, schoolId, existing, grants, context, reason);
    } else {
      const onlyParent = existing.role === 'Parent' && effectiveSchoolRoles(existing).every((r) => r === 'Parent');
      if (!dropAll || !onlyParent) return dropAll ? 'none' : 'kept';
      const now = new Date().toISOString();
      await this.dynamoDBClient.updateItem(
        client,
        context.tenantId,
        EntityKeyBuilder.roleAssignment(userId, schoolId),
        'SET isActive = :isActive, deactivatedAt = :now, deactivatedBy = :by, deactivationReason = :reason, updatedAt = :now, updatedBy = :by' +
        (mode === 'dual' ? ', grants = :grants' : ''),
        { ':isActive': false, ':now': now, ':by': context.userId, ':reason': reason, ...(mode === 'dual' && { ':grants': grants }) },
      );
    }
    await this.recordIfChanged({ client, userId, schoolId, existing }, context, {
      action: 'ROLE_GUARDIAN_GRANT_ENDED',
      subject: { studentId },
      reason,
      actorKind: 'system',
    });
    const left = mode === 'on' ? rolesFromGrants(grants)?.roles ?? [] : [];
    return left.includes('Parent') ? 'kept' : 'removed';
  }

  /**
   * A staff assignment or employment ended at this row's school. `off` and
   * `dual` deactivate the row as before (`dual` also stores the grants left
   * once the staff roles go); `on` removes only the staff roles, so a
   * guardian's Parent or a student's Student grant keeps the row active.
   */
  private async endStaffRoles(
    client: DynamoDBDocumentClient,
    existing: RoleAssignment,
    mode: GrantsMode,
    reason: string,
    context: RequestContext,
  ): Promise<void> {
    await this.writeEndStaffRoles(client, existing, mode, reason, context);
    await this.recordIfChanged(
      { client, userId: existing.userId, schoolId: existing.schoolId, existing },
      context,
      { action: 'ROLE_ENDED_WITH_STAFF', subject: {}, reason },
    );
  }

  private async writeEndStaffRoles(
    client: DynamoDBDocumentClient,
    existing: RoleAssignment,
    mode: GrantsMode,
    reason: string,
    context: RequestContext,
  ): Promise<void> {
    const grants = mode === 'off' ? undefined : replaceGrants(liveGrants(existing), isStaffRole);
    if (mode === 'on') {
      await this.writeFromGrants(client, existing.userId, existing.schoolId, existing, grants!, context, reason);
      return;
    }
    const now = new Date().toISOString();
    await this.dynamoDBClient.updateItem(
      client,
      context.tenantId,
      EntityKeyBuilder.roleAssignment(existing.userId, existing.schoolId),
      'SET isActive = :isActive, deactivatedAt = :deactivatedAt, deactivatedBy = :deactivatedBy, ' +
      'deactivationReason = :reason, updatedAt = :updatedAt, updatedBy = :updatedBy' +
      (grants ? ', grants = :grants' : ''),
      {
        ':isActive': false,
        ':deactivatedAt': now,
        ':deactivatedBy': context.userId,
        ':reason': reason,
        ':updatedAt': now,
        ':updatedBy': context.userId,
        ...(grants && { ':grants': grants }),
      },
    );
    this.logger.log(`Role assignment deactivated: ${existing.userId} at ${existing.schoolId} (reason: ${reason})`);
  }

  /**
   * CORE-4.B11 — after a role-sync write, one people audit row when the row's
   * access fields changed (role sync re-runs often; an unchanged row records
   * nothing). The actor is the person whose action triggered the sync.
   * Best-effort: an audit failure never fails the sync.
   */
  private async recordIfChanged(
    seen: WriteCapture,
    context: RequestContext,
    event: Pick<PeopleAuditEvent, 'action' | 'subject' | 'reason' | 'actorKind'>,
  ): Promise<void> {
    if (!seen.client || !seen.userId || !seen.schoolId) return;
    try {
      const after = await this.dynamoDBClient.getItem<RoleAssignment>(
        seen.client,
        context.tenantId,
        EntityKeyBuilder.roleAssignment(seen.userId, seen.schoolId),
      );
      const before = roleAuditSnapshot(seen.existing);
      const now = roleAuditSnapshot(after);
      if (JSON.stringify(before) === JSON.stringify(now)) return;
      const base = roleAuditTarget(seen.userId, seen.schoolId);
      await this.peopleAudit.record(context, {
        action: event.action,
        target: base.target,
        subject: { ...base.subject, ...event.subject },
        before,
        after: now,
        ...(event.reason && { reason: event.reason }),
        ...(event.actorKind && { actorKind: event.actorKind }),
      });
    } catch (err: unknown) {
      this.logger.error(`people audit after role sync failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** `dual`: the old write left `role` as it was; only the grants changed. */
  private async storeGrants(
    client: DynamoDBDocumentClient,
    userId: string,
    schoolId: string,
    grants: RoleGrant[],
    context: RequestContext,
  ): Promise<void> {
    await this.dynamoDBClient.updateItem(
      client,
      context.tenantId,
      EntityKeyBuilder.roleAssignment(userId, schoolId),
      'SET grants = :grants, updatedAt = :updatedAt, updatedBy = :updatedBy',
      { ':grants': grants, ':updatedAt': new Date().toISOString(), ':updatedBy': context.userId },
    );
  }

  /**
   * `on`: the row becomes what its grants say — every granted role, the most
   * senior as `role`, active while any grant remains and deactivated (with
   * `reason`) when none does. The whole state is rewritten from the grants, so
   * a row a `dual` write left behind is made consistent by the next `on` write.
   */
  async writeFromGrants(
    client: DynamoDBDocumentClient,
    userId: string,
    schoolId: string,
    existing: RoleAssignment | null | undefined,
    grants: RoleGrant[],
    context: RequestContext,
    reason: string,
  ): Promise<void> {
    const key = EntityKeyBuilder.roleAssignment(userId, schoolId);
    const derived = rolesFromGrants(grants);
    const now = new Date().toISOString();

    if (!derived) {
      if (!existing) return;
      if (!existing.isActive) {
        if (!sameGrants(existing.grants, grants)) await this.storeGrants(client, userId, schoolId, grants, context);
        return;
      }
      await this.dynamoDBClient.updateItem(
        client,
        context.tenantId,
        key,
        'SET isActive = :isActive, deactivatedAt = :now, deactivatedBy = :by, deactivationReason = :reason, ' +
        'grants = :grants, updatedAt = :now, updatedBy = :by, #version = if_not_exists(#version, :zero) + :inc',
        { ':isActive': false, ':now': now, ':by': context.userId, ':reason': reason, ':grants': grants, ':zero': 0, ':inc': 1 },
        undefined,
        { '#version': 'version' },
      );
      this.logger.log(`Role assignment deactivated: ${userId} at ${schoolId} (no grants left; ${reason})`);
      return;
    }

    if (!existing) {
      const created = createRoleAssignment(context.tenantId, userId, schoolId, derived.role, context.userId);
      created.roles = derived.roles;
      created.grants = grants;
      await this.dynamoDBClient.putItem(client, created);
      this.logger.log(`Role assignment created: ${userId} → ${derived.roles.join('+')} at ${schoolId}`);
      return;
    }

    const reactivating = !existing.isActive;
    const unchanged = !reactivating
      && existing.role === derived.role
      && effectiveSchoolRoles(existing).join(',') === derived.roles.join(',')
      && sameGrants(existing.grants, grants);
    if (unchanged) return;

    const sets = [
      '#role = :role', 'roles = :roles', 'grants = :grants', 'isActive = :isActive',
      'gsi3pk = :gsi3pk', 'gsi3sk = :gsi3sk', 'updatedAt = :now', 'updatedBy = :by', '#version = if_not_exists(#version, :zero) + :inc',
    ];
    const values: Record<string, unknown> = {
      ':role': derived.role,
      ':roles': derived.roles,
      ':grants': grants,
      ':isActive': true,
      ':gsi3pk': GSIKeyBuilder.schoolUsers(context.tenantId, schoolId),
      ':gsi3sk': GSIKeyBuilder.schoolUserRole(derived.role, userId),
      ':now': now,
      ':by': context.userId,
      ':zero': 0,
      ':inc': 1,
    };
    if (existing.role !== derived.role) {
      sets.push('previousRole = :previousRole');
      values[':previousRole'] = existing.role;
    }
    if (reactivating) {
      sets.push(
        'assignedAt = :now', 'assignedBy = :by', 'reactivatedAt = :now', 'reactivatedFrom = :previousRole',
        'deactivatedAt = :nullVal', 'deactivatedBy = :nullVal', 'deactivationReason = :nullVal',
      );
      values[':previousRole'] = existing.role;
      values[':nullVal'] = null;
    }
    await this.dynamoDBClient.updateItem(
      client,
      context.tenantId,
      key,
      `SET ${sets.join(', ')}`,
      values,
      undefined,
      { '#role': 'role', '#version': 'version' },
    );
    this.logger.log(`Role assignment ${reactivating ? 'reactivated' : 'updated'}: ${userId} → ${derived.roles.join('+')} at ${schoolId}`);
  }

  /**
   * Backfill RoleAssignments for all existing staff-user pairs.
   * Scans all Staff entities with a linked userId and creates
   * RoleAssignments for each active school assignment.
   * Idempotent — safe to run multiple times.
   */
  async backfillFromStaff(
    context: RequestContext,
  ): Promise<{ synced: number; skipped: number; errors: number }> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    let synced = 0;
    let skipped = 0;
    let errors = 0;

    // Query all Staff entities for this tenant
    const staffResult = await this.dynamoDBClient.query<Staff>(
      client,
      context.tenantId,
      'STAFF#',
      'entityType = :entityType',
      { ':entityType': 'STAFF' },
      undefined,
      1000,
    );

    for (const staff of staffResult.items) {
      if (!staff.userId || !BACKFILL_EMPLOYMENT_STATUSES.has(staff.employmentStatus)) {
        skipped++;
        continue;
      }

      const assignments = staff.schoolAssignments || [];
      for (const assignment of assignments) {
        if (assignment.endDate) {
          skipped++;
          continue;
        }

        try {
          // A deactivated row records a deliberate revocation; a backfill must
          // not undo it the way syncRoleAssignment's reactivation path would.
          const existing = await this.dynamoDBClient.getItem<RoleAssignment>(
            client,
            context.tenantId,
            EntityKeyBuilder.roleAssignment(staff.userId, assignment.schoolId),
          );
          if (existing && !existing.isActive) {
            skipped++;
            continue;
          }
          await this.syncRoleAssignment(
            staff.userId,
            assignment.schoolId,
            assignment.role as StaffRole,
            context,
            staff.staffId,
          );
          synced++;
        } catch (err: any) {
          this.logger.error(`Backfill error for staff ${staff.staffId}: ${err.message}`);
          errors++;
        }
      }
    }

    this.logger.log(`Backfill complete: synced=${synced}, skipped=${skipped}, errors=${errors}`);
    return { synced, skipped, errors };
  }
}
