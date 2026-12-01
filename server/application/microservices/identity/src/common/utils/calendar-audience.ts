import type { SchoolRole } from '../entities/base.entity';
import type { CalendarEvent, CalendarEventDescriptor } from '../entities/calendar-date.entity';

export interface FamilyViewerScope {
  isParent: boolean;
  isStudent: boolean;
}

const FAMILY_ONLY_ROLES: ReadonlySet<SchoolRole> = new Set(['Parent', 'Student']);

const STAFF_ONLY_EVENT_TYPES: ReadonlySet<CalendarEventDescriptor> = new Set([
  'teacher_only',
  'in_service',
]);

/**
 * Returns the family viewer scope when the user holds ONLY Parent and/or
 * Student roles at the target school (no staff role). Returns null for
 * staff roles so staff see all calendar events unfiltered.
 */
export function resolveFamilyViewerScope(
  roles: readonly SchoolRole[],
): FamilyViewerScope | null {
  if (roles.length === 0) return null;
  if (roles.some((r) => !FAMILY_ONLY_ROLES.has(r))) return null;
  return {
    isParent: roles.includes('Parent'),
    isStudent: roles.includes('Student'),
  };
}

/**
 * Filter a CalendarDate's events for a Parent/Student portal viewer (BE-PERM-0).
 *
 * Rules:
 * - Events with `audience === 'faculty'` are always hidden from families.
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
