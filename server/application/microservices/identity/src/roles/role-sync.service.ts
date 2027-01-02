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
import { onRecordAsRead } from '../common/services/record-as-read';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { queryEveryPage } from '../common/services/query-pages';
import { versionGuard } from '@app/common-utils';
import {
  RoleAssignment,
  ROLE_SENIORITY,
  RoleGrant,
  STAFF_SCHOOL_ROLES,
  createRoleAssignment,
  effectiveGrants,
  USER_DEACTIVATED_REASON,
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
import type { StaffAssignment } from '../common/entities/staff-assignment.entity';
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
 * CORE-4.B02 (LC-05): `role` / `roles[]` are derived from a row's active
 * grants, so ending one source (a staff assignment) leaves the others (a
 * guardian's Parent). The `grantsWrite` flag that staged this was removed in
 * CORE-5.B99, at its final value `on`.
 */

/**
 * The grants a row holds now. An inactive row holds only what was stored on
 * it; it never reads as legacy grants, which would revive the role it was
 * deactivated with.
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
    try {
      await this.syncRoleAssignmentOrThrow(userId, schoolId, staffRole, context, staffId);
    } catch (error: any) {
      this.logger.error(
        `Failed to sync role assignment for user ${userId} at school ${schoolId}: ${error.message}`,
        error.stack,
      );
    }
  }

  /** `syncRoleAssignment` for a caller that must tell the operator the role was not written. */
  async syncRoleAssignmentOrThrow(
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
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const schoolRole = await this.seniorStaffRole(client, context.tenantId, schoolId, staffRole, staffId);

    await onRecordAsRead(async () => {
      const existing = await this.dynamoDBClient.getItem<RoleAssignment>(
        client,
        context.tenantId,
        EntityKeyBuilder.roleAssignment(userId, schoolId),
        true,
      );
      Object.assign(seen, { client, userId, schoolId, existing });

      const grants = replaceGrants(liveGrants(existing), isStaffOwned, {
        role: schoolRole,
        source: 'staff',
        ...(staffId && { sourceId: staffId }),
        grantedBy: context.userId,
        grantedAt: new Date().toISOString(),
      });
      await this.writeFromGrants(client, userId, schoolId, existing, grants, context, 'staff_sync');
    });
  }

  /**
   * Undo of a staff join at one school: drops the grants this staff record
   * gave and puts back the ones the join replaced. Hand-given, guardian and
   * student grants are left alone. Throws, so the unlink can be sent again.
   */
  async undoStaffJoin(userId: string, schoolId: string, staffId: string, prior: RoleGrant[], context: RequestContext): Promise<void> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const seen: WriteCapture = {};
    await onRecordAsRead(async () => {
      const existing = await this.dynamoDBClient.getItem<RoleAssignment>(client, context.tenantId, EntityKeyBuilder.roleAssignment(userId, schoolId), true);
      Object.assign(seen, { client, userId, schoolId, existing });
      const fromThisStaff = (g: RoleGrant) => g.source === 'staff' && g.sourceId === staffId;
      // An inactive row is not revived, but one that re-enabling the login would restore loses these grants too.
      if (!existing?.isActive) {
        if (existing?.deactivationReason === USER_DEACTIVATED_REASON) await this.dropStaffRolesFromRestore(client, existing, 'staff_unlinked', context, fromThisStaff);
        return;
      }
      const kept = liveGrants(existing).filter((g) => !fromThisStaff(g));
      const grants = prior.reduce((all, g) => (all.some((h) => sameGrants([h], [g])) ? all : [...all, g]), kept);
      if (sameGrants(liveGrants(existing), grants)) return;
      await this.writeFromGrants(client, userId, schoolId, existing, grants, context, 'staff_unlinked');
    });
    await this.recordIfChanged(seen, context, { action: 'ROLE_REMOVED_BY_UNLINK', subject: { staffId } });
  }

  /**
   * A staff member can hold several active assignments at one school. The role
   * is the most senior of them, whichever was synced; `staffRole` stands in
   * when there is no assignment row.
   */
  private async seniorStaffRole(
    client: DynamoDBDocumentClient,
    tenantId: string,
    schoolId: string,
    staffRole: StaffRole,
    staffId: string | undefined,
  ): Promise<SchoolRole> {
    const active = staffId ? await this.activeAssignments(client, tenantId, schoolId, staffId) : [];
    const roles = (active.length ? active.map((a) => a.role as StaffRole) : [staffRole]).map(staffRoleToSchoolRole);
    return roles.sort((a, b) => ROLE_SENIORITY[b] - ROLE_SENIORITY[a] || a.localeCompare(b))[0];
  }

  private async activeAssignments(client: DynamoDBDocumentClient, tenantId: string, schoolId: string, staffId: string): Promise<StaffAssignment[]> {
    const rows = await queryEveryPage<StaffAssignment>(
      this.dynamoDBClient, client, tenantId, `STAFF#${staffId}#ASSIGN#`,
      'entityType = :entityType', { ':entityType': 'STAFF_ASSIGNMENT' }, 500, true,
    );
    return rows.filter((a) => a.schoolId === schoolId && a.assignmentStatus === 'active');
  }

  /**
   * One assignment at a school ended. With another still active there, the role
   * follows what is left; otherwise the staff roles go.
   */
  async endStaffAssignmentRole(userId: string, schoolId: string, staffId: string, context: RequestContext): Promise<void> {
    let remaining: StaffAssignment | undefined;
    try {
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
      const existing = await this.dynamoDBClient.getItem<RoleAssignment>(client, context.tenantId, EntityKeyBuilder.roleAssignment(userId, schoolId));
      if (!existing?.isActive) return;
      [remaining] = await this.activeAssignments(client, context.tenantId, schoolId, staffId);
    } catch (error: unknown) {
      this.logger.error(`Could not read remaining assignments for user ${userId} at school ${schoolId}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (remaining) await this.syncRoleAssignment(userId, schoolId, remaining.role as StaffRole, context, staffId);
    else await this.deactivateRoleAssignment(userId, schoolId, 'staff_assignment_ended', context);
  }

  /**
   * Assign a SchoolRole directly (no StaffRole mapping).
   * Used for non-staff roles like Parent and Student.
   *
   * CORE-4.B04 — a Parent grant has `source: 'guardian'` and a Student
   * grant `source: 'student'`, with the student id as `sourceId`. A guardian
   * holds one grant per child at the school; a student row holds one Student
   * grant. Either replaces a legacy grant of the same role. A Teacher granted
   * parent access keeps Teacher.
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
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

      await onRecordAsRead(async () => {
        const existing = await this.dynamoDBClient.getItem<RoleAssignment>(
          client,
          context.tenantId,
          EntityKeyBuilder.roleAssignment(userId, schoolId),
          true,
        );
        Object.assign(seen, { client, userId, schoolId, existing });

        const source: RoleGrant['source'] = schoolRole === 'Parent' ? 'guardian' : schoolRole === 'Student' ? 'student' : 'admin';
        const grants = replaceGrants(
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
        await this.writeFromGrants(client, userId, schoolId, existing, grants, context, `${source}_grant`);
      });
    } catch (error: any) {
      this.logger.error(
        `Failed to assign school role for user ${userId} at school ${schoolId}: ${error.message}`,
        error.stack,
      );
      // Rethrow: callers answer PARENT_ROLE_WRITE_FAILED, or (event consumers) retry.
      throw error;
    }
  }

  /**
   * Left behind by every guardian unlink, even when there was no grant to end, so link
   * and unlink events handled out of order settle to the later one. Monotonic: an older
   * unlink arriving late never overwrites a newer `unlinkedAt`.
   */
  private async markGuardianEnded(client: any, userId: string, schoolId: string, studentId: string, unlinkedAt: string, context: RequestContext): Promise<void> {
    const key = `GUARDIAN_END#${userId}#${schoolId}#${studentId}`;
    const at = Date.parse(unlinkedAt);
    const canonical = Number.isFinite(at) ? new Date(at).toISOString() : unlinkedAt;
    const existing = await this.dynamoDBClient.getItem<{ unlinkedAt?: string }>(client, context.tenantId, key, true);
    if (existing?.unlinkedAt && Number.isFinite(at) && Date.parse(existing.unlinkedAt) >= at) {
      return;
    }
    try {
      await this.dynamoDBClient.updateItem(
        client,
        context.tenantId,
        key,
        'SET entityType = :entityType, userId = :userId, schoolId = :schoolId, studentId = :studentId, unlinkedAt = :unlinkedAt, #ttl = :ttl',
        {
          ':entityType': 'GUARDIAN_END',
          ':userId': userId,
          ':schoolId': schoolId,
          ':studentId': studentId,
          ':unlinkedAt': canonical,
          ':ttl': Math.floor((Number.isFinite(at) ? at : Date.now()) / 1000) + 7 * 86_400,
        },
        'attribute_not_exists(unlinkedAt) OR unlinkedAt < :unlinkedAt',
        { '#ttl': 'ttl' },
      );
    } catch (error: unknown) {
      if ((error as { name?: string })?.name === 'ConditionalCheckFailedException') return;
      throw error;
    }
  }

  /** True when an unlink of this child was processed at or after `linkedAt`. */
  async guardianEndedSince(userId: string, schoolId: string, studentId: string, linkedAt: string, context: RequestContext): Promise<boolean> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const row = await this.dynamoDBClient.getItem<{ unlinkedAt?: string }>(client, context.tenantId, `GUARDIAN_END#${userId}#${schoolId}#${studentId}`, true);
    return !!row?.unlinkedAt && Date.parse(row.unlinkedAt) >= Date.parse(linkedAt);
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
      const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);

      await onRecordAsRead(async () => {
        const existing = await this.dynamoDBClient.getItem<RoleAssignment>(
          client,
          context.tenantId,
          EntityKeyBuilder.roleAssignment(userId, schoolId),
          true,
        );

        if (!existing || !existing.isActive) {
          this.logger.debug(`No active role assignment to deactivate: ${userId} at ${schoolId}`);
          return;
        }
        await this.endStaffRoles(client, existing, reason, context);
      });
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
   * Best-effort: a failure is logged, not thrown.
   */
  async deactivateAllRoleAssignments(
    userId: string,
    reason: string,
    context: RequestContext,
  ): Promise<void> {
    try {
      await this.endStaffRolesForUser(userId, reason, context);
    } catch (error: any) {
      this.logger.error(
        `Failed to deactivate all role assignments for user ${userId}: ${error.message}`,
        error.stack,
      );
    }
  }

  /**
   * CORE-6.B03 — employment ended: every active role row of the user loses its
   * staff roles (every page), so a guardian's Parent or a Student grant keeps
   * its row active. Throws on any failure, so the lifecycle command can stop
   * before it records the new status; repeating it is a no-op.
   */
  async endStaffRolesForUser(userId: string, reason: string, context: RequestContext): Promise<number> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const rows: RoleAssignment[] = [];
    let cursor: Record<string, unknown> | undefined;
    do {
      const page = await this.dynamoDBClient.query<RoleAssignment>(
        client, context.tenantId, `USER#${userId}#ROLE#`, undefined, undefined, undefined, 500, cursor,
      );
      // A deactivated user's rows are restored on re-enable, so their staff grants end too.
      rows.push(...page.items.filter((r) => r.isActive || r.deactivationReason === USER_DEACTIVATED_REASON));
      cursor = page.lastEvaluatedKey ? JSON.parse(Buffer.from(page.lastEvaluatedKey, 'base64').toString()) : undefined;
    } while (cursor);
    for (const row of rows) {
      let listed: RoleAssignment | null | undefined = row;
      await onRecordAsRead(async () => {
        const current = listed ?? await this.dynamoDBClient.getItem<RoleAssignment>(
          client, context.tenantId, EntityKeyBuilder.roleAssignment(row.userId, row.schoolId), true,
        );
        listed = undefined;
        if (current?.isActive) await this.endStaffRoles(client, current, reason, context);
        else if (current?.deactivationReason === USER_DEACTIVATED_REASON) await this.dropStaffRolesFromRestore(client, current, reason, context);
      });
    }
    if (rows.length) this.logger.log(`Ended staff roles on ${rows.length} role row(s) for user ${userId} (reason: ${reason})`);
    return rows.length;
  }

  /** Takes the staff roles out of a row that re-enabling its user would restore. */
  private async dropStaffRolesFromRestore(
    client: DynamoDBDocumentClient,
    row: RoleAssignment,
    reason: string,
    context: RequestContext,
    drop: (g: RoleGrant) => boolean = isStaffRole,
  ): Promise<void> {
    const held = effectiveGrants(row);
    const grants = replaceGrants(held, drop);
    if (grants.length === held.length) return;
    const derived = rolesFromGrants(grants);
    const guard = versionGuard(row);
    await this.dynamoDBClient.updateItem(
      client,
      context.tenantId,
      EntityKeyBuilder.roleAssignment(row.userId, row.schoolId),
      (derived ? 'SET #role = :role, #roles = :roles, gsi3sk = :gsi3sk, ' : 'SET deactivationReason = :reason, ') +
      'grants = :grants, updatedAt = :now, updatedBy = :by, #version = if_not_exists(#version, :zero) + :inc',
      {
        ...(derived
          ? { ':role': derived.role, ':roles': derived.roles, ':gsi3sk': GSIKeyBuilder.schoolUserRole(derived.role, row.userId) }
          : { ':reason': reason }),
        ':grants': grants, ':now': new Date().toISOString(), ':by': context.userId, ':zero': 0, ':inc': 1, ...guard.values,
      },
      guard.condition,
      { ...(derived && { '#role': 'role', '#roles': 'roles' }), '#version': 'version' },
    );
    await this.recordIfChanged(
      { client, userId: row.userId, schoolId: row.schoolId, existing: row },
      context,
      { action: 'ROLE_ENDED_WITH_STAFF', subject: {}, reason },
    );
  }

  /**
   * CORE-5.B15 (LC-14) — a guardian link to `studentId` at this school was
   * deleted. The guardian grant for that child goes; when no linked child
   * remains at the school (`remainingAtSchool` = 0) every guardian grant and a
   * legacy Parent grant go too, and the row deactivates if nothing else is
   * granted. A grant issued after `unlinkedAt` (a re-link racing the event)
   * is kept.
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
    await this.markGuardianEnded(client, userId, schoolId, studentId, unlinkedAt, context);
    return onRecordAsRead(() => this.endGuardianGrantRows(client, userId, schoolId, studentId, remainingAtSchool, unlinkedAt, context));
  }

  /** Ends this child's grant only, whenever it was issued, when a recorded unlink turns up after it was written. */
  async revokeGuardianGrant(userId: string, schoolId: string, studentId: string, context: RequestContext): Promise<'removed' | 'kept' | 'none'> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    return onRecordAsRead(() => this.endGuardianGrantRows(client, userId, schoolId, studentId, 1, new Date().toISOString(), context));
  }

  private async endGuardianGrantRows(
    client: any,
    userId: string,
    schoolId: string,
    studentId: string,
    remainingAtSchool: number,
    unlinkedAt: string,
    context: RequestContext,
  ): Promise<'removed' | 'kept' | 'none'> {
    const existing = await this.dynamoDBClient.getItem<RoleAssignment>(client, context.tenantId, EntityKeyBuilder.roleAssignment(userId, schoolId), true);
    if (!existing || !existing.isActive) return 'none';
    const dropAll = remainingAtSchool === 0;
    const ends = (g: RoleGrant) =>
      (!g.grantedAt || g.grantedAt <= unlinkedAt)
      && ((g.source === 'guardian' && (dropAll || g.sourceId === studentId)) || (dropAll && g.source === 'legacy' && g.role === 'Parent'));
    const before = liveGrants(existing);
    const grants = replaceGrants(before, ends);
    if (sameGrants(before, grants)) return 'none';
    await this.writeFromGrants(client, userId, schoolId, existing, grants, context, 'guardian unlinked');
    await this.recordIfChanged({ client, userId, schoolId, existing }, context, {
      action: 'ROLE_GUARDIAN_GRANT_ENDED',
      subject: { studentId },
      reason: 'guardian unlinked',
      actorKind: 'system',
    });
    return (rolesFromGrants(grants)?.roles ?? []).includes('Parent') ? 'kept' : 'removed';
  }

  /**
   * CORE-11.B01 (POL-05) — the student's own login loses its Student grant
   * for this student at the school (a transfer moved it, or the POL-05
   * window closed). A grant issued after `endedAt` is kept, as for guardians.
   */
  async endStudentGrant(
    userId: string,
    schoolId: string,
    studentId: string,
    endedAt: string,
    context: RequestContext,
  ): Promise<'removed' | 'kept' | 'none'> {
    return onRecordAsRead(() => this.endStudentGrantOnce(userId, schoolId, studentId, endedAt, context));
  }

  private async endStudentGrantOnce(
    userId: string,
    schoolId: string,
    studentId: string,
    endedAt: string,
    context: RequestContext,
  ): Promise<'removed' | 'kept' | 'none'> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const existing = await this.dynamoDBClient.getItem<RoleAssignment>(client, context.tenantId, EntityKeyBuilder.roleAssignment(userId, schoolId), true);
    if (!existing || !existing.isActive) return 'none';
    const ends = (g: RoleGrant) =>
      (!g.grantedAt || g.grantedAt <= endedAt)
      && ((g.source === 'student' && g.sourceId === studentId) || (g.source === 'legacy' && g.role === 'Student'));
    const before = liveGrants(existing);
    const grants = replaceGrants(before, ends);
    if (sameGrants(before, grants)) return 'none';
    await this.writeFromGrants(client, userId, schoolId, existing, grants, context, 'student access ended');
    await this.recordIfChanged({ client, userId, schoolId, existing }, context, {
      action: 'ROLE_STUDENT_GRANT_ENDED',
      subject: { studentId },
      reason: 'student access ended',
      actorKind: 'system',
    });
    return (rolesFromGrants(grants)?.roles ?? []).includes('Student') ? 'kept' : 'removed';
  }

  /**
   * A staff assignment or employment ended at this row's school: only the
   * staff roles go, so a guardian's Parent or a student's Student grant keeps
   * the row active.
   */
  private async endStaffRoles(
    client: DynamoDBDocumentClient,
    existing: RoleAssignment,
    reason: string,
    context: RequestContext,
  ): Promise<void> {
    const grants = replaceGrants(liveGrants(existing), isStaffRole);
    await this.writeFromGrants(client, existing.userId, existing.schoolId, existing, grants, context, reason);
    await this.recordIfChanged(
      { client, userId: existing.userId, schoolId: existing.schoolId, existing },
      context,
      { action: 'ROLE_ENDED_WITH_STAFF', subject: {}, reason },
    );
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

  /** An inactive row whose grants changed without granting any role: store the grants only. */
  private async storeGrants(
    client: DynamoDBDocumentClient,
    userId: string,
    schoolId: string,
    grants: RoleGrant[],
    existing: RoleAssignment,
    context: RequestContext,
  ): Promise<void> {
    const guard = versionGuard(existing);
    await this.dynamoDBClient.updateItem(
      client,
      context.tenantId,
      EntityKeyBuilder.roleAssignment(userId, schoolId),
      'SET grants = :grants, updatedAt = :updatedAt, updatedBy = :updatedBy, #version = if_not_exists(#version, :zero) + :inc',
      { ':grants': grants, ':updatedAt': new Date().toISOString(), ':updatedBy': context.userId, ':zero': 0, ':inc': 1, ...guard.values },
      guard.condition,
      { '#version': 'version' },
    );
  }

  /**
   * The row becomes what its grants say — every granted role, the most
   * senior as `role`, active while any grant remains and deactivated (with
   * `reason`) when none does. The whole state is rewritten from the grants.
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
        if (!sameGrants(existing.grants, grants)) await this.storeGrants(client, userId, schoolId, grants, existing, context);
        return;
      }
      // CORE-13.B02 (DATA-08) — grants are read, changed and written back, so only over what was read.
      const guard = versionGuard(existing);
      await this.dynamoDBClient.updateItem(
        client,
        context.tenantId,
        key,
        'SET isActive = :isActive, deactivatedAt = :now, deactivatedBy = :by, deactivationReason = :reason, ' +
        'grants = :grants, updatedAt = :now, updatedBy = :by, #version = if_not_exists(#version, :zero) + :inc',
        { ':isActive': false, ':now': now, ':by': context.userId, ':reason': reason, ':grants': grants, ':zero': 0, ':inc': 1, ...guard.values },
        guard.condition,
        { '#version': 'version' },
      );
      this.logger.log(`Role assignment deactivated: ${userId} at ${schoolId} (no grants left; ${reason})`);
      return;
    }

    if (!existing) {
      const created = createRoleAssignment(context.tenantId, userId, schoolId, derived.role, context.userId);
      created.roles = derived.roles;
      created.grants = grants;
      await this.dynamoDBClient.putItem(client, created, 'attribute_not_exists(entityKey)');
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
      '#role = :role', '#roles = :roles', 'grants = :grants', 'isActive = :isActive',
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
    const guard = versionGuard(existing);
    await this.dynamoDBClient.updateItem(
      client,
      context.tenantId,
      key,
      `SET ${sets.join(', ')}`,
      { ...values, ...guard.values },
      guard.condition,
      { '#role': 'role', '#roles': 'roles', '#version': 'version' },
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

    // CORE-13.B01 (DATA-05) — every page: Limit applies before the filter.
    // CORE-13.B03 (DATA-06) — the STAFF_ASSIGNMENT rows are the source, read in
    // the same pass over the STAFF# prefix.
    const rows = await queryEveryPage<Staff | StaffAssignment>(
      this.dynamoDBClient, client, context.tenantId, 'STAFF#',
      'entityType IN (:staff, :assignment)', { ':staff': 'STAFF', ':assignment': 'STAFF_ASSIGNMENT' },
    );
    const rowsByStaff = new Map<string, StaffAssignment[]>();
    for (const row of rows) {
      if (row.entityType !== 'STAFF_ASSIGNMENT') continue;
      rowsByStaff.set(row.staffId, [...(rowsByStaff.get(row.staffId) ?? []), row]);
    }

    for (const staff of rows.filter((r): r is Staff => r.entityType === 'STAFF')) {
      if (!staff.userId || !BACKFILL_EMPLOYMENT_STATUSES.has(staff.employmentStatus)) {
        skipped++;
        continue;
      }

      const own = rowsByStaff.get(staff.staffId) ?? [];
      const rowSchools = new Set(own.map((a) => a.schoolId));
      const assignments = [
        ...own.map((a) => ({ schoolId: a.schoolId, role: a.role, endDate: a.assignmentStatus === 'active' ? undefined : a.endDate ?? a.updatedAt })),
        // A school with no row at all predates the rows (until the 13.B04 repair); its embedded entry still counts.
        ...(staff.schoolAssignments ?? []).filter((a) => !rowSchools.has(a.schoolId)),
      ];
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
