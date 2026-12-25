import { Logger, ServiceUnavailableException } from '@nestjs/common';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { EntityKeyBuilder, type RequestContext, type SchoolRole } from '../entities/base.entity';
import { effectiveSchoolRoles, type RoleAssignment } from '../entities/role-assignment.entity';
import type { CalendarEvent, CalendarEventDescriptor } from '../entities/calendar-date.entity';
import type { DynamoDBClientService } from '../services/dynamodb-client.service';

export interface FamilyViewerScope {
  isParent: boolean;
  isStudent: boolean;
}

const logger = new Logger('CalendarAudience');

const FAMILY_ONLY_ROLES: ReadonlySet<SchoolRole> = new Set(['Parent', 'Student']);

const STAFF_ONLY_EVENT_TYPES: ReadonlySet<CalendarEventDescriptor> = new Set([
  'teacher_only',
  'in_service',
]);

/** Most restrictive family scope (used when failing closed on missing/inactive role row). */
export const STRICTEST_FAMILY_SCOPE: FamilyViewerScope = {
  isParent: false,
  isStudent: true,
};

/**
 * Returns the family viewer scope when the user holds ONLY Parent and/or
 * Student roles at the target school (no staff role). Returns null for
 * staff roles so staff see all calendar events unfiltered.
 */
export function resolveFamilyViewerScope(
  roles: readonly SchoolRole[],
): FamilyViewerScope | null {
  if (roles.length === 0) return STRICTEST_FAMILY_SCOPE;
  if (roles.some((r) => !FAMILY_ONLY_ROLES.has(r))) return null;
  return {
    isParent: roles.includes('Parent'),
    isStudent: roles.includes('Student'),
  };
}

/**
 * B4 (fail-closed): resolve whether a caller should see the family-filtered
 * view or the full staff view for a school.
 *
 * - `TenantAdmin` returns `null` (staff view).
 * - DynamoDB lookup error throws `503 ServiceUnavailableException` (fail closed;
 *   never falls back to staff view).
 * - Missing, inactive, or expired role row returns `STRICTEST_FAMILY_SCOPE`
 *   (fail closed; never leaks staff-only events or internal notes).
 */
export async function resolveViewerScopeFromDynamoDB(
  dynamoDBClient: Pick<DynamoDBClientService, 'getItem'>,
  client: DynamoDBDocumentClient,
  schoolId: string,
  context: RequestContext,
): Promise<FamilyViewerScope | null> {
  if (context.globalRole === 'TenantAdmin') {
    return null;
  }

  let roleRow: RoleAssignment | null;
  try {
    roleRow = await dynamoDBClient.getItem<RoleAssignment>(
      client,
      context.tenantId,
      EntityKeyBuilder.roleAssignment(context.userId, schoolId),
    );
  } catch (err: any) {
    logger.error(
      `Failed to resolve calendar viewer scope for user=${context.userId} school=${schoolId}: ${err?.message ?? err}`,
    );
    throw new ServiceUnavailableException({
      code: 'CALENDAR_SCOPE_UNAVAILABLE',
      errorCode: 'CALENDAR_SCOPE_UNAVAILABLE',
      message: 'Unable to verify calendar viewer scope; please retry.',
    });
  }

  if (!roleRow || !roleRow.isActive) {
    return STRICTEST_FAMILY_SCOPE;
  }
  if (roleRow.expiresAt && new Date(roleRow.expiresAt) <= new Date()) {
    return STRICTEST_FAMILY_SCOPE;
  }
  return resolveFamilyViewerScope(effectiveSchoolRoles(roleRow));
}

/**
 * Whether a CalendarBlock's childEventType is staff-only (hidden from families).
 */
export function isStaffOnlyBlockEventType(childEventType?: string): boolean {
  return !!childEventType && STAFF_ONLY_EVENT_TYPES.has(childEventType as CalendarEventDescriptor);
}

/**
 * Filter a CalendarDate's events for a Parent/Student portal viewer (BE-PERM-0).
 *
 * Rules:
 * - Events with `familiesSee: false` or `audience === 'faculty'` are always hidden from families.
 * - Staff-only event types (`teacher_only`, `in_service`) are hidden unless
 *   explicitly targeted to `'all'`, `'community'`, `'parents'`, or `'students'`.
 * - Events with `audience === 'parents'` require a Parent viewer.
 * - Events with `audience === 'students'` are visible to both Students and Parents.
 * - Events with `audience` unset, `'all'`, or `'community'` are visible to families.
 */
export function filterCalendarEventsForFamily(
  events: readonly CalendarEvent[],
  scope: FamilyViewerScope,
): CalendarEvent[] {
  return events.filter((event) => {
    if (event.familiesSee === false) {
      return false;
    }
    const audience = event.audience;
    if (audience === 'faculty') {
      return false;
    }
    if (!audience && STAFF_ONLY_EVENT_TYPES.has(event.eventType)) {
      return false;
    }
    if (audience === 'parents') {
      return scope.isParent;
    }
    if (audience === 'students') {
      return scope.isStudent || scope.isParent;
    }
    return true;
  });
}
