/**
 * Role Assignment Schemas - Identity Service (ABAC)
 * 
 * Zod schemas for role-based access control DTOs.
 */

import { z } from 'zod';
import { isoDateSchema } from '../common';
import { globalRoleSchema } from './user.schema';

// ============================================
// Enums
// ============================================

export const permissionActionSchema = z.enum([
  'view',
  'create',
  'edit',
  'delete',
  'manage',
  'approve',
  'send',
  'export',
  'update',
  'publish',
  'transition',
  'enter',
]);
export type PermissionAction = z.infer<typeof permissionActionSchema>;

export const permissionEffectSchema = z.enum(['allow', 'deny']);
export type PermissionEffect = z.infer<typeof permissionEffectSchema>;

export const abacSchoolRoleSchema = z.enum([
  'Principal',
  'VicePrincipal',
  'Teacher',
  'Accountant',
  'Staff',
  'Counselor',
  'Nurse',
  'TransportCrew',
  'Librarian',
  'Support',
  'Student',
  'Parent',
]);
export type AbacSchoolRole = z.infer<typeof abacSchoolRoleSchema>;

// ============================================
// Role Grants (Platform Core S4, CORE-4.B00)
// ============================================

/**
 * Where a role at a school comes from. A row holds one grant per source, so
 * ending one (a staff assignment, a guardian link) leaves the others. Rows
 * written before grants existed read as `legacy` grants of their roles.
 */
export const roleGrantSourceSchema = z.enum(['admin', 'staff', 'guardian', 'student', 'legacy']);
export type RoleGrantSource = z.infer<typeof roleGrantSourceSchema>;

export const roleGrantSchema = z.object({
  role: abacSchoolRoleSchema,
  source: roleGrantSourceSchema,
  /** The record the grant follows: the staff id, the guardian link, the student id. */
  sourceId: z.string().optional(),
  grantedBy: z.string(),
  grantedAt: isoDateSchema,
});
export type RoleGrantDto = z.infer<typeof roleGrantSchema>;

// ============================================
// Permission Override Schema
// ============================================

export const permissionOverrideSchema = z.object({
  resource: z.string().min(1),
  action: permissionActionSchema,
  effect: permissionEffectSchema,
});

export type PermissionOverrideDto = z.infer<typeof permissionOverrideSchema>;

// ============================================
// Assign Role Schema
// ============================================

export const assignRoleSchema = z.object({
  schoolId: z.string().min(1),
  role: abacSchoolRoleSchema,
  departmentId: z.string().optional(),
  permissionOverrides: z.array(permissionOverrideSchema).optional(),
  expiresAt: isoDateSchema.optional(),
});

export type AssignRoleDto = z.infer<typeof assignRoleSchema>;

// ============================================
// Update Role Schema
// ============================================

export const updateRoleSchema = z.object({
  /** The version the page read; a later one refuses the write with VERSION_CONFLICT. */
  expectedVersion: z.number().int().min(0).optional(),
  role: abacSchoolRoleSchema.optional(),
  departmentId: z.string().optional(),
  permissionOverrides: z.array(permissionOverrideSchema).optional(),
  isActive: z.boolean().optional(),
  /** `null` clears the end date; omitted leaves it unchanged. */
  expiresAt: isoDateSchema.nullable().optional(),
});

export type UpdateRoleDto = z.infer<typeof updateRoleSchema>;

// ============================================
// Role Assignment Response Schema
// ============================================

export const roleAssignmentResponseSchema = z.object({
  version: z.number().int().optional(),
  userId: z.string(),
  schoolId: z.string(),
  schoolName: z.string().optional(),
  role: abacSchoolRoleSchema,
  /** Every role held at the school; `role` is the most senior of them. */
  roles: z.array(abacSchoolRoleSchema).optional(),
  /** Why each role is held (CORE-4.B01). Rows written before grants read as `legacy`. */
  grants: z.array(roleGrantSchema).optional(),
  departmentId: z.string().optional(),
  permissionOverrides: z.array(permissionOverrideSchema).optional(),
  isActive: z.boolean(),
  assignedAt: isoDateSchema,
  assignedBy: z.string(),
  expiresAt: isoDateSchema.optional(),
});

export type RoleAssignmentResponseDto = z.infer<typeof roleAssignmentResponseSchema>;

// ============================================
// User Roles Response Schema
// ============================================

export const userRolesResponseSchema = z.object({
  userId: z.string(),
  globalRole: z.string(),
  schoolRoles: z.array(roleAssignmentResponseSchema),
});

export type UserRolesResponseDto = z.infer<typeof userRolesResponseSchema>;

// ============================================
// Permission Check Schemas
// ============================================

export const checkPermissionSchema = z.object({
  resource: z.string().min(1),
  action: permissionActionSchema,
  schoolId: z.string().optional(),
  /** #1628 R4B-12: with no schoolId, allow when the caller holds the permission at any active school. */
  anySchool: z.boolean().optional(),
});

export type CheckPermissionDto = z.infer<typeof checkPermissionSchema>;

export const checkPermissionResponseSchema = z.object({
  allowed: z.boolean(),
  reason: z.string().optional(),
});

export type CheckPermissionResponseDto = z.infer<typeof checkPermissionResponseSchema>;

// ============================================
// Change Global Role Schema
// ============================================

export type GlobalRoleDto = z.infer<typeof globalRoleSchema>;

export const changeGlobalRoleSchema = z.object({
  globalRole: globalRoleSchema,
});

export type ChangeGlobalRoleDto = z.infer<typeof changeGlobalRoleSchema>;

export const changeGlobalRoleResponseSchema = z.object({
  userId: z.string(),
  previousRole: globalRoleSchema,
  newRole: globalRoleSchema,
  sessionsRevoked: z.number(),
});

export type ChangeGlobalRoleResponseDto = z.infer<typeof changeGlobalRoleResponseSchema>;

// ============================================
// Change School Role Schema
// ============================================

export const changeSchoolRoleSchema = z.object({
  newRole: abacSchoolRoleSchema,
  departmentId: z.string().optional(),
  permissionOverrides: z.array(permissionOverrideSchema).optional(),
  expiresAt: isoDateSchema.optional(),
});

export type ChangeSchoolRoleDto = z.infer<typeof changeSchoolRoleSchema>;

// ============================================
// Deactivate Role Schema
// ============================================

export const deactivateRoleSchema = z.object({
  reason: z.string().min(1),
});

export type DeactivateRoleDto = z.infer<typeof deactivateRoleSchema>;


// ============================================
// Resolved permissions (GET /users/me/permissions, CORE-4.B06)
// ============================================

export const schoolPermissionSetSchema = z.object({
  schoolId: z.string(),
  /** Every active role the caller holds at the school, most senior first. */
  roles: z.array(abacSchoolRoleSchema),
  /** The union of the roles' defaults with the row's overrides applied (deny wins). */
  permissions: z.array(z.string()),
  /** #2395 — a review grant: the server refuses every write at this school. */
  readOnly: z.boolean().optional(),
});
export type SchoolPermissionSetDto = z.infer<typeof schoolPermissionSetSchema>;

/** @deprecated Kept for one release beside `schools`; carries the primary role only. */
export const legacySchoolPermissionsSchema = z.object({
  schoolId: z.string(),
  role: z.string(),
  departmentId: z.string().optional(),
  defaultPermissions: z.array(z.string()),
  overrides: z.array(z.object({ resource: z.string(), action: z.string(), effect: z.string() })),
});

export const userPermissionsResponseSchema = z.object({
  userId: z.string(),
  globalRole: z.string(),
  isFullAccess: z.boolean(),
  /** #2395 — the account is read-only: the server refuses every write it makes, at every school. */
  readOnly: z.boolean().optional(),
  schools: z.array(schoolPermissionSetSchema),
  schoolPermissions: z.array(legacySchoolPermissionsSchema),
});
export type UserPermissionsResponseDto = z.infer<typeof userPermissionsResponseSchema>;

// ============================================
// Role defaults (GET /roles/defaults, CORE-4.B07)
// ============================================

export const roleDefaultsResponseSchema = z.object({
  roles: z.array(z.object({ role: abacSchoolRoleSchema, permissions: z.array(z.string()) })),
});
export type RoleDefaultsResponseDto = z.infer<typeof roleDefaultsResponseSchema>;

// ============================================
// Review access (#2395): a read-only account the owner grants for a set time
// ============================================

/** The longest one review grant may run; the owner grants again for more. */
export const REVIEW_ACCESS_MAX_DAYS = 7;

export const grantReviewAccessSchema = z.object({
  schoolId: z.string().min(1),
  /** When the grant ends: in the future, at most REVIEW_ACCESS_MAX_DAYS away. */
  expiresAt: isoDateSchema,
  reason: z.string().min(1).max(500),
});
export type GrantReviewAccessDto = z.infer<typeof grantReviewAccessSchema>;

export const endReviewAccessSchema = z.object({
  reason: z.string().min(1).max(500),
});
export type EndReviewAccessDto = z.infer<typeof endReviewAccessSchema>;

export const reviewAccessResponseSchema = z.object({
  userId: z.string(),
  /** Locked accounts stay read-only for good; ending a grant only stops its reads. */
  readOnly: z.boolean(),
  grants: z.array(z.object({
    schoolId: z.string(),
    expiresAt: isoDateSchema.optional(),
    active: z.boolean(),
  })),
});
export type ReviewAccessResponseDto = z.infer<typeof reviewAccessResponseSchema>;
