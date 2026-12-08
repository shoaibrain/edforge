import { SetMetadata } from '@nestjs/common';

export const PERMISSION_KEY = 'requiredPermission';

export interface RequiredPermission {
  resource: string;
  action: string;
  /** Route param name containing the schoolId (default: 'schoolId') */
  schoolIdParam?: string;
  /** If true, verify DynamoDB globalRole for TenantAdmin bypass (catches recently-demoted admins). Default: false */
  verifyDynamoRole?: boolean;
  /**
   * If true and no schoolId is supplied on the request, allow non-TenantAdmin callers
   * who hold the required permission at any active school in the tenant (used for
   * static non-school lookups such as GET /holiday-seeds while maintaining FE back-compat).
   * When schoolId IS supplied, standard school-scoped checking still applies.
   */
  allowAnySchool?: boolean;
  /** Other resource:action pairs that also satisfy the check (any one is enough). */
  alternatives?: Array<{ resource: string; action: string }>;
}

/**
 * Decorator to require a specific resource permission for an endpoint.
 * Use with PermissionGuard. TenantAdmin bypasses this check.
 *
 * @example
 * @RequirePermission({ resource: 'students', action: 'view', schoolIdParam: 'schoolId' })
 * @UseGuards(JwtAuthGuard, PermissionGuard)
 * async getStudents() { ... }
 */
export const RequirePermission = (permission: RequiredPermission) =>
  SetMetadata(PERMISSION_KEY, permission);
