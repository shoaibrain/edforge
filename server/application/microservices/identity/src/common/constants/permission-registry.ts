/**
 * Permission Registry — Canonical catalog of all resources, actions, and metadata.
 * Single source of truth for permission definitions across the identity service.
 *
 * Used by:
 * - GET /permissions/catalog endpoint (frontend consumes this)
 * - Startup validation of DEFAULT_ROLE_PERMISSIONS
 * - Future: permission assignment UI
 */

export interface PermissionDefinition {
  resource: string;
  actions: string[];
  description: string;
  category: PermissionCategory;
}

export type PermissionCategory =
  | 'academic'
  | 'student-management'
  | 'staff-management'
  | 'finance'
  | 'health'
  | 'scheduling'
  | 'portal'
  | 'administration'
  | 'organization';

export const PERMISSION_REGISTRY: PermissionDefinition[] = [
  {
    resource: 'students',
    actions: ['view', 'create', 'edit', 'delete', 'manage', 'export'],
    description: 'Student records and profiles',
    category: 'student-management',
  },
  {
    resource: 'teachers',
    actions: ['view', 'create', 'edit', 'delete', 'manage'],
    description: 'Teacher profiles and assignments',
    category: 'staff-management',
  },
  {
    resource: 'staff',
    actions: ['view', 'create', 'edit', 'delete', 'manage'],
    description: 'Non-teaching staff records',
    category: 'staff-management',
  },
  {
    resource: 'grades',
    actions: ['view', 'create', 'edit', 'delete', 'export'],
    description: 'Student grades and assessments',
    category: 'academic',
  },
  {
    resource: 'attendance',
    actions: ['view', 'create', 'edit', 'delete', 'export'],
    description: 'Student and staff attendance records',
    category: 'academic',
  },
  {
    resource: 'enrollment',
    actions: ['view', 'create', 'edit', 'delete', 'approve', 'export'],
    description: 'Student enrollment management',
    category: 'student-management',
  },
  {
    resource: 'courses',
    actions: ['view', 'create', 'edit', 'delete', 'manage'],
    description: 'Course catalog and course offering management',
    category: 'academic',
  },
  {
    resource: 'scheduling',
    actions: ['view', 'create', 'edit', 'delete', 'manage'],
    description: 'Class and event scheduling',
    category: 'scheduling',
  },
  {
    // School calendar: academic years, grading periods, holidays, blocks and
    // events. Every school role holds `view`; `edit` (C-D6) is held by
    // TenantAdmin (org-wide), Principal and VicePrincipal (own school).
    resource: 'calendar',
    actions: ['view', 'edit'],
    description: 'School calendar: academic years, grading periods, holidays, blocks and events',
    category: 'scheduling',
  },
  {
    resource: 'calendar-events',
    actions: ['create'],
    description: 'Add one event to the school calendar; the service limits which kinds each role may add',
    category: 'scheduling',
  },
  {
    // Scoped section classwork & attachment reads (separated from scheduling:view
    // under BE-PERM-0 so Student/Parent portals read published classwork for their
    // enrolled sections without holding broad scheduling:view).
    resource: 'classwork',
    actions: ['view'],
    description: 'Section classwork items and attachments',
    category: 'academic',
  },
  {
    resource: 'reports',
    actions: ['view', 'export', 'finance'],
    description: 'Report generation and viewing',
    category: 'administration',
  },
  {
    resource: 'settings',
    actions: ['school', 'manage'],
    description: 'School and system settings',
    category: 'administration',
  },
  {
    // Sprint C.0-followup — branding configuration permission key. TenantAdmin
    // auto-bypasses PermissionGuard; Principal gets `configure` via
    // DEFAULT_ROLE_PERMISSIONS. `view` is open today (BrandingController.getBranding
    // is unauthenticated past the JwtAuthGuard) but the key exists so a future
    // tightening pass can require it.
    resource: 'branding',
    actions: ['view', 'configure'],
    description: 'School branding and PDF document visual identity',
    category: 'administration',
  },
  // PDF Templates — Sprint C.1.3 (read-only) + C.2.x (editor write path).
  // `view` granted to school-scoped roles that need to render PDFs
  // (Principal, etc.); `configure` reserved for the C.2.x editor sprint.
  {
    resource: 'pdf-templates',
    actions: ['view', 'configure'],
    description: 'Per-school PDF template configuration (per-docType)',
    category: 'administration',
  },
  {
    resource: 'billing',
    actions: ['view', 'create', 'edit', 'delete', 'manage'],
    description: 'Billing and invoicing',
    category: 'finance',
  },
  {
    resource: 'payroll',
    actions: ['view', 'create', 'edit', 'manage'],
    description: 'Staff payroll',
    category: 'finance',
  },
  {
    resource: 'expenses',
    actions: ['view', 'create', 'edit', 'delete', 'approve', 'manage'],
    description: 'School expense tracking',
    category: 'finance',
  },
  {
    resource: 'special-programs',
    actions: ['view', 'create', 'edit', 'delete', 'manage'],
    description: 'Special education and counseling programs',
    category: 'student-management',
  },
  {
    resource: 'health-records',
    actions: ['view', 'create', 'edit', 'delete', 'manage'],
    description: 'Student health records',
    category: 'health',
  },
  {
    resource: 'incidents',
    actions: ['view', 'create', 'edit', 'manage'],
    description: 'Student incidents (discipline and care); manage closes one and tells the family',
    category: 'student-management',
  },
  {
    resource: 'student-portal',
    actions: ['grades', 'attendance', 'schedule', 'assignments'],
    description: 'Student self-service portal',
    category: 'portal',
  },
  {
    resource: 'parent-portal',
    actions: ['grades', 'attendance', 'schedule', 'fees'],
    description: 'Parent self-service portal',
    category: 'portal',
  },
  // IEMIS (Nepal CEHRD) integration — Sprint 1+.
  // Gated by GlobalRole=TenantAdmin in V1 (permissions are the canonical
  // names, mirrored in `@aibrains/shared-types` IemisPermission enum).
  // `manage-templates` is platform-operator-only.
  {
    resource: 'iemis',
    actions: ['import', 'export', 'verify-code', 'view-audit', 'manage-templates'],
    description: 'IEMIS (Nepal CEHRD) reporting middleware operations',
    category: 'administration',
  },
  // Education Organization Domain
  {
    resource: 'education-organizations',
    actions: ['view', 'create', 'edit', 'delete', 'manage'],
    description: 'SEA, LEA, ESC hierarchy management',
    category: 'organization',
  },
  // Phase 1 — school-configurable grade levels (catalog selection model).
  // The frontend packages/abac already declares this resource; backend
  // mirrors here so PermissionGuard recognizes it. Principal/VP/Teacher/
  // Staff role mappings live in DEFAULT_ROLE_PERMISSIONS (separate file).
  {
    resource: 'gradelevels',
    actions: ['view', 'create', 'edit', 'delete', 'manage'],
    description: 'School-configurable grade level selection (catalog model)',
    category: 'organization',
  },
  {
    resource: 'exams',
    actions: ['view', 'create', 'update', 'transition', 'delete'],
    description: 'Exams, their papers and lifecycle transitions',
    category: 'academic',
  },
  {
    resource: 'exam-scores',
    actions: ['enter'],
    description: 'Exam mark entry, correction and removal',
    category: 'academic',
  },
  {
    resource: 'result-cards',
    actions: ['view', 'update', 'publish'],
    description: 'Exam result cards, remarks and publication',
    category: 'academic',
  },
  {
    resource: 'inquiries',
    actions: ['view', 'create', 'edit'],
    description: 'Admissions inquiries: leads, stages, follow-ups and activity (admitting a lead needs students:create)',
    category: 'academic',
  },
  {
    // #2382 — copy a grade's courses and offerings from last session into the current one.
    resource: 'course-copy',
    actions: ['create'],
    description: "Copy last year's courses and offerings into the current year",
    category: 'academic',
  },
  {
    // #2403 — the crew of one bus (aide): read their own trips, enter boarding scans.
    resource: 'transport-crew',
    actions: ['view', 'enter'],
    description: 'Their own bus only: trips and boarding scans',
    category: 'academic',
  },
  {
    resource: 'transport',
    actions: ['view', 'manage', 'edit'],
    description: 'School transport: vehicles and routes (manage), student pickup and drop assignments (edit)',
    category: 'academic',
  },
  {
    resource: 'library',
    actions: ['view', 'manage', 'edit', 'approve'],
    description: 'School library: catalogue and settings (manage), issue and return (edit), billing or waiving late fines (approve)',
    category: 'academic',
  },
  {
    resource: 'staff-assignments',
    actions: ['view', 'create', 'edit', 'delete'],
    description: 'Staff-to-school assignment management',
    category: 'staff-management',
  },
  {
    resource: 'employment-history',
    actions: ['view'],
    description: 'Staff employment status change history',
    category: 'staff-management',
  },
];

/**
 * Validate that DEFAULT_ROLE_PERMISSIONS only reference registry-defined
 * resource:action combinations. Call at startup to catch misconfigurations.
 *
 * Handles wildcard patterns: `*:*`, `resource:*`, `resource:action1,action2`
 */
export function validatePermissionsAgainstRegistry(
  defaultPermissions: Record<string, string[]>,
  registry: PermissionDefinition[]
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const resourceActionMap = new Map<string, Set<string>>();

  for (const def of registry) {
    resourceActionMap.set(def.resource, new Set(def.actions));
  }

  for (const [role, perms] of Object.entries(defaultPermissions)) {
    for (const perm of perms) {
      const colonIdx = perm.indexOf(':');
      if (colonIdx === -1) {
        errors.push(`${role}: invalid format '${perm}' (missing colon separator)`);
        continue;
      }

      const resource = perm.substring(0, colonIdx);
      const actionsStr = perm.substring(colonIdx + 1);

      // Full wildcard — skip validation
      if (resource === '*') continue;

      const registeredActions = resourceActionMap.get(resource);
      if (!registeredActions) {
        errors.push(`${role}: unknown resource '${resource}' in '${perm}'`);
        continue;
      }

      // Action wildcard — skip action validation
      if (actionsStr === '*') continue;

      // Validate each comma-separated action
      for (const action of actionsStr.split(',')) {
        if (!registeredActions.has(action)) {
          errors.push(`${role}: unknown action '${action}' for resource '${resource}' in '${perm}'`);
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}
