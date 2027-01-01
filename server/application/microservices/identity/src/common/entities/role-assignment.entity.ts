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
   * Access is decided by `role` / `roles[]`, which every writer derives from
   * these. Absent on rows written before grants — `effectiveGrants` reads those.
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

  /** #2395 — a review grant: read-only Principal + Accountant, always with expiresAt. Writes are refused by the account's lock. */
  readOnly?: boolean;
  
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
  | 'export'
  | 'update'
  | 'publish'
  | 'transition'
  | 'enter';

/**
 * The roles a row grants. `roles[]` is trusted only when it contains `role`:
 * role changes made before `roles[]` was kept in step left the old role in the
 * array, and a stale entry must never grant access.
 */
export function effectiveSchoolRoles(assignment: Pick<RoleAssignment, 'role' | 'roles'>): SchoolRole[] {
  const { role, roles } = assignment;
  return roles && roles.length > 0 && roles.includes(role) ? roles : [role];
}

/** Role seniority — higher is more senior. A row's primary `role` is the most senior it holds. */
export const ROLE_SENIORITY: Record<string, number> = {
  Principal: 100,
  VicePrincipal: 80,
  Teacher: 60,
  Accountant: 60,
  Counselor: 50,
  Nurse: 50,
  Staff: 40,
  Student: 20,
  Parent: 10,
  // Below Parent: a parent who is also a bus aide keeps Parent as the main role, so the family view's data scope still resolves.
  TransportCrew: 5,
  // Below Parent for the same reason; TransportCrew stays last.
  Librarian: 7,
  Support: 6,
};

/** Roles only staff hold; ending a staff assignment or employment ends them, whatever granted them. */
export const STAFF_SCHOOL_ROLES: ReadonlySet<SchoolRole> = new Set<SchoolRole>([
  'Principal', 'VicePrincipal', 'Teacher', 'Accountant', 'Staff', 'Counselor', 'Nurse', 'TransportCrew', 'Librarian', 'Support',
]);

const grantKey = (g: RoleGrant) => `${g.role}|${g.source}|${g.sourceId ?? ''}`;

/**
 * `grants` without the ones `drop` matches, plus `add`. A grant equal to `add`
 * (same role, source and sourceId) is kept as it was, with its original date.
 */
export function replaceGrants(grants: RoleGrant[], drop: (g: RoleGrant) => boolean, add?: RoleGrant): RoleGrant[] {
  const kept = grants.filter((g) => !drop(g) || (add !== undefined && grantKey(g) === grantKey(add)));
  return add && !kept.some((g) => grantKey(g) === grantKey(add)) ? [...kept, add] : kept;
}

/** `deactivationReason` on the rows that re-enabling the user restores. */
export const USER_DEACTIVATED_REASON = 'User deactivated';

/** Same grants by role, source and sourceId, in any order. */
export function sameGrants(a: RoleGrant[] | undefined, b: RoleGrant[] | undefined): boolean {
  const key = (gs: RoleGrant[] | undefined) => (gs ?? []).map(grantKey).sort().join(',');
  return key(a) === key(b);
}

/** The `role` and `roles[]` grants yield: every granted role, most senior first. Null when there are none. */
export function rolesFromGrants(grants: RoleGrant[]): { role: SchoolRole; roles: SchoolRole[] } | null {
  const roles = [...new Set(grants.map((g) => g.role))].sort((x, y) => (ROLE_SENIORITY[y] ?? 0) - (ROLE_SENIORITY[x] ?? 0));
  return roles.length > 0 ? { role: roles[0], roles } : null;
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
    'calendar:view,edit',
    'calendar-events:create',  // school events, clubs, drills, deadlines, staff meetings
    'classwork:view',
    'students:*',
    'teachers:*',
    'staff:*',
    'grades:*',
    'attendance:*',
    'enrollment:*',
    'courses:*',
    'course-copy:create',  // #2382 — copy last year's courses and offerings
    'scheduling:*',
    'reports:*',
    'education-organizations:view',
    'staff-assignments:*',
    'employment-history:view',
    'billing:*',
    'branding:configure',  // Sprint C.0-followup — PDF branding + letterhead config
    'branding:view',
    'pdf-templates:view',  // Sprint C.1.3 — read current PDF template per (school, docType)
    'gradelevels:*',       // Phase 1 — Principal configures which grade levels the school uses
    'exams:*',
    'exam-scores:*',
    'result-cards:*',
    'inquiries:*',  // #1938
    'transport:*',  // #1935
    'library:*',  // #1936
    'incidents:view,create,edit,manage',  // #2419 — all at their school; manage = close and tell the family
    'health-records:view',  // #2384 — the service returns the limited view only
  ],
  VicePrincipal: [
    'calendar:view,edit',
    'calendar-events:create',
    'classwork:view',
    'students:view,edit',
    'teachers:view,edit',
    'staff:view',
    'grades:view,create,edit',
    'attendance:*',
    'enrollment:view,edit,export',  // CORE-1.B04 — roster export; Principal has it via enrollment:*
    'courses:view',
    'course-copy:create',  // #2382 — the copy alone, not courses:create (approved Curriculum screen gives the VP the copy)
    'scheduling:view,edit',
    'reports:view,export',
    'education-organizations:view',
    'staff-assignments:view,create,edit',
    'employment-history:view',
    // #2441 — the vice principal never acts on money (owner rule, Dec 2026,
    // replacing R9's routine-billing entry of 2026-07-09): billing view only.
    // checkPermission reads per-row allow overrides first, so a VP row seeded
    // with a billing allow override keeps it; this narrows the default only.
    'billing:view',
    'gradelevels:view,edit',  // Phase 1 — VP can adjust but not delete/manage
    'exams:view,create,update,transition',  // D2 — no exams:delete
    'exam-scores:enter',
    'result-cards:view,update,publish',
    'inquiries:view,create,edit',
    'transport:view,manage,edit',
    'library:view,manage,edit,approve',
    'incidents:view,create,edit,manage',  // #2419
    'health-records:view',  // #2384 — limited view only, decided in the service
  ],
  Teacher: [
    'calendar:view',
    'calendar-events:create',  // #2682 own class activities and deadlines, limited in the service
    'classwork:view',
    'students:view',
    'grades:view,create,edit',
    'attendance:view,create,edit',
    'courses:view',
    'scheduling:view',
    'gradelevels:view',  // Phase 1 — Teacher reads grade levels for course filters
    'exams:view',
    'enrollment:view',  // exam mark sheet roster (FE#1141); students:view already lists every student
    'exam-scores:enter',  // D1 — academics limits it to the teacher's own course sections
    'transport:view',  // a teacher's own students only
    'library:view',
    'incidents:view,create,edit',  // #2419 — the service limits these to incidents they reported
  ],
  Accountant: [
    'calendar:view',
    'calendar-events:create',  // fee dates only, decided in the service
    'students:view',
    'billing:*',
    'payroll:view',
    'expenses:*',
    'reports:finance',
    'transport:view',
    'library:view,approve',  // bills or waives late fines
  ],
  Staff: [
    'calendar:view',
    'classwork:view',
    'students:view',
    'attendance:view',
    'scheduling:view',
    'billing:view',
    'gradelevels:view',  // Phase 1 — Staff reads grade levels for filters
    'inquiries:view,create,edit',  // #1938 — the front office keeps the leads
    'transport:view,edit',  // #1935 — the transport office assigns riders
    'library:view,edit',  // #1936 — edit = issue and return
    'incidents:view,create,edit',  // #2419 — own reports only, in the service
  ],
  Counselor: [
    'calendar:view',
    'classwork:view',
    'students:view',
    'special-programs:*',
    'scheduling:view',
    'incidents:view,create,edit,manage',  // #2419
  ],
  Nurse: [
    'calendar:view',
    'calendar-events:create',  // #2682 health events, limited in the service
    'students:view',
    'health-records:*',
    'incidents:view,create,edit',  // #2419 — own reports only, in the service
  ],
  // #2403 — a bus aide (or other crew): their own bus only, enforced in the
  // transport routes by the bus's crew assignment. No transport:view, so the
  // school-wide route, rider and live reads refuse them; no students, fees or contacts.
  TransportCrew: [
    'calendar:view',
    'transport-crew:view,enter',
  ],
  // Least access until the school grants more: no students, fees or contacts.
  Librarian: [
    'calendar:view',
    'library:view,edit',  // edit = issue and return
  ],
  // Support, IT and contractor job titles.
  Support: [
    'calendar:view',
  ],
  Student: [
    'calendar:view',
    'classwork:view',
    'student-portal:grades',
    'student-portal:attendance',
    'student-portal:schedule',
    'student-portal:assignments',
    'students:view',
    'grades:view',
    'attendance:view',
    'courses:view',
    'enrollment:view',
    'billing:view',
  ],
  Parent: [
    'calendar:view',
    'classwork:view',
    'parent-portal:grades',
    'parent-portal:attendance',
    'parent-portal:schedule',
    'parent-portal:fees',
    'students:view',
    'grades:view',
    'attendance:view',
    'courses:view',
    'enrollment:view',
    // No billing:create (FIN-1.9): it let parents reach staff billing writes
    // (audit S-02). It was held for online payment, which needs a gateway
    // (roadmap); re-grant it with the gateway work, behind its own route check.
    'billing:view',
  ],
};

