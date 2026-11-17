/**
 * Role Assignment Entity for Identity Service (ABAC)
 * 
 * Key Structure:
 * - PK: TENANT#{tenantId}
 * - SK: USER#{userId}#ROLE#{schoolId}
 * 
 * This enables:
 * - Query all roles for a user: PK=TENANT#{tid}, SK begins_with USER#{uid}#ROLE#
 * - Query specific role: PK=TENANT#{tid}, SK=USER#{uid}#ROLE#{schoolId}
 */

import {
  BaseEntity,
  SchoolRole,
  EntityKeyBuilder,
  GSIKeyBuilder,
} from './base.entity';

/**
 * Role assignment entity - assigns a user to a role within a specific school
 *
 * Multi-role (Project Midnight Lockin P0.14): a user can hold multiple roles
 * at the same school (e.g. Shahid Alam at Saraswati is both Principal and
 * Teacher). Backward-compat approach: keep the existing `role` field as the
 * "primary" role (highest seniority in `roles[]`) and add `roles: SchoolRole[]`
 * to carry the full set. SK pattern unchanged — one row per (user, school)
 * pair — so no data migration is required.
 */
export interface RoleAssignment extends BaseEntity {
  entityType: 'ROLE_ASSIGNMENT';

  // Assignment identity
  userId: string;
  schoolId: string;

  /** Primary role — highest seniority in `roles[]`. Kept for backward-compat. */
  role: SchoolRole;

  /**
   * All active roles the user holds at this school. Permission checks union
   * across this array (deny-wins still applies). When absent (legacy rows),
   * `[role]` is the implicit value.
   */
  roles?: SchoolRole[];

  /**
   * Why each role is held (CORE-4.B01, LC-05): one grant per role and source.
   * Access is still decided by `role` / `roles[]`; under flag `grantsWrite`
   * the writers keep these current and, at `on`, derive `roles[]` from them.
   * Absent on rows written before grants — `effectiveGrants` reads those.
   */
  grants?: RoleGrant[];
  
  // Optional: department-level assignment for teachers
  departmentId?: string;
  
  // Optional: specific permissions overrides
  permissionOverrides?: PermissionOverride[];
  
  // Assignment metadata
  assignedAt: string;
  assignedBy: string;
  expiresAt?: string;  // Optional: for temporary assignments
  
  // Status
  isActive: boolean;
  deactivatedAt?: string;
  deactivatedBy?: string;
  deactivationReason?: string;

  // Role change history
  previousRole?: string;
  previousRoleDeactivatedAt?: string;

  // Reactivation tracking
  reactivatedAt?: string;
  reactivatedFrom?: string;

  // GSI3 keys for school-user queries
  gsi3pk?: string;
  gsi3sk?: string;
}

export type RoleGrantSource = 'admin' | 'staff' | 'guardian' | 'student' | 'legacy';

export interface RoleGrant {
  role: SchoolRole;
  source: RoleGrantSource;
  /** The record the grant follows: the staff id, the guardian link, the student id. */
  sourceId?: string;
  grantedBy: string;
  grantedAt: string;
}

/**
 * Permission override for fine-grained access control
 */
export interface PermissionOverride {
  resource: string;  // e.g., 'students', 'grades', 'attendance'
  action: PermissionAction;
  effect: 'allow' | 'deny';
  conditions?: Record<string, any>;
}

/**
 * Permission actions
 */
export type PermissionAction = 
  | 'view' 
  | 'create' 
  | 'edit' 
  | 'delete' 
  | 'manage' 
  | 'approve' 
  | 'send' 
  | 'export';

/**
 * The roles a row grants. `roles[]` is trusted only when it contains `role`:
 * role changes made before `roles[]` was kept in step left the old role in the
 * array, and a stale entry must never grant access.
 */
export function effectiveSchoolRoles(assignment: Pick<RoleAssignment, 'role' | 'roles'>): SchoolRole[] {
  const { role, roles } = assignment;
  return roles && roles.length > 0 && roles.includes(role) ? roles : [role];
}

/**
 * The row's grants. A row written before grants reads as one `legacy` grant
 * per role it effectively holds, attributed to its assignment.
 */
export function effectiveGrants(
  assignment: Pick<RoleAssignment, 'role' | 'roles' | 'grants' | 'assignedBy' | 'assignedAt'>,
): RoleGrant[] {
  if (assignment.grants && assignment.grants.length > 0) return assignment.grants;
  return effectiveSchoolRoles(assignment).map((role) => ({
    role,
    source: 'legacy',
    grantedBy: assignment.assignedBy,
    grantedAt: assignment.assignedAt,
  }));
}

/**
 * Create a new RoleAssignment entity
 */
export function createRoleAssignment(
  tenantId: string,
  userId: string,
  schoolId: string,
  role: SchoolRole,
  assignedBy: string,
  options?: {
    departmentId?: string;
    permissionOverrides?: PermissionOverride[];
    expiresAt?: string;
  }
): RoleAssignment {
  const now = new Date().toISOString();
  
  return {
    tenantId,
    entityKey: EntityKeyBuilder.roleAssignment(userId, schoolId),
    entityType: 'ROLE_ASSIGNMENT',
    userId,
    schoolId,
    role,
    roles: [role],
    departmentId: options?.departmentId,
    permissionOverrides: options?.permissionOverrides,
    assignedAt: now,
    assignedBy,
    expiresAt: options?.expiresAt,
    isActive: true,
    gsi3pk: GSIKeyBuilder.schoolUsers(tenantId, schoolId),
    gsi3sk: GSIKeyBuilder.schoolUserRole(role, userId),
    createdAt: now,
    createdBy: assignedBy,
    updatedAt: now,
    updatedBy: assignedBy,
    version: 1,
  };
}

/**
 * Default permissions by role
 * Used when no overrides are specified
 */
export const DEFAULT_ROLE_PERMISSIONS: Record<SchoolRole, string[]> = {
  Principal: [
    'students:*',
    'teachers:*',
    'staff:*',
    'grades:*',
    'attendance:*',
    'enrollment:*',
    'courses:*',
    'scheduling:*',
    'reports:*',
    'settings:school',
    'education-organizations:*',
    'staff-assignments:*',
    'employment-history:view',
    'billing:*',
    'branding:configure',  // Sprint C.0-followup — PDF branding + letterhead config
    'branding:view',
    'pdf-templates:view',  // Sprint C.1.3 — read current PDF template per (school, docType)
    'gradelevels:*',       // Phase 1 — Principal configures which grade levels the school uses
  ],
  VicePrincipal: [
    'students:view,edit',
    'teachers:view,edit',
    'staff:view',
    'grades:view,edit',
    'attendance:*',
    'enrollment:view,edit,export',  // CORE-1.B04 — roster export; Principal has it via enrollment:*
    'courses:view',
    'scheduling:view,edit',
    'reports:view,export',
    'education-organizations:view',
    'staff-assignments:view,create,edit',
    'employment-history:view',
    // R9 (Slice 2, owner decision 2026-07-09): VP sees + enters routine
    // billing, but NOT billing:manage/delete — so negotiated-pricing
    // agreements (create/activate/override/cancel), payment reversals,
    // student-account manage, and gateway config stay with Principal +
    // Accountant. Was an unreviewed `billing:*` seed grant (UNVERIFIED
    // since Feb), load-bearing for EPIC-FB negotiated pricing once the
    // agreements surface was gated at billing:manage (FB-2.0b).
    // NOTE: this narrows the DEFAULT only. checkPermission (roles.service.ts)
    // evaluates explicit per-assignment permissionOverrides FIRST, so any
    // live VP row manually seeded with a billing:manage/`*` ALLOW override
    // keeps it — this is not a data migration. VP grants normally come from
    // defaults (no override in the fixtures), so in practice the narrow
    // takes effect immediately.
    'billing:view,create,edit',
    'gradelevels:view,edit',  // Phase 1 — VP can adjust but not delete/manage
  ],
  Teacher: [
    'students:view',
    'grades:view,edit',
    'attendance:view,create,edit',
    'courses:view',
    'scheduling:view',
    'gradelevels:view',  // Phase 1 — Teacher reads grade levels for course filters
  ],
  Accountant: [
    'students:view',
    'billing:*',
    'payroll:view',
    'expenses:*',
    'reports:finance',
  ],
  Staff: [
    'students:view',
    'attendance:view',
    'scheduling:view',
    'billing:view',
    'gradelevels:view',  // Phase 1 — Staff reads grade levels for filters
  ],
  Counselor: [
    'students:view',
    'special-programs:*',
    'scheduling:view',
  ],
  Nurse: [
    'students:view',
    'health-records:*',
  ],
  Student: [
    'student-portal:grades',
    'student-portal:attendance',
    'student-portal:schedule',
    'student-portal:assignments',
    'students:view',
    'grades:view',
    'attendance:view',
    'scheduling:view',
    'courses:view',
    'enrollment:view',
    'billing:view',
  ],
  Parent: [
    'parent-portal:grades',
    'parent-portal:attendance',
    'parent-portal:schedule',
    'parent-portal:fees',
    'students:view',
    'grades:view',
    'attendance:view',
    'scheduling:view',
    'courses:view',
    'enrollment:view',
    // No billing:create (FIN-1.9): it let parents reach staff billing writes
    // (audit S-02). It was held for online payment, which needs a gateway
    // (roadmap); re-grant it with the gateway work, behind its own route check.
    'billing:view',
  ],
};

