import { SetMetadata } from '@nestjs/common';

export const PORTAL_TIMETABLE_READ_KEY = 'acad:portalTimetableRead';

/**
 * #1651: a Student or Parent may read their own (child's) class timetable
 * through `GET ...?view=timetable&from=&to=` without holding `scheduling:view`.
 * PermissionGuard grants nothing else on the route; the service scopes the
 * rows to the caller's linked students.
 */
export const PortalTimetableRead = () => SetMetadata(PORTAL_TIMETABLE_READ_KEY, true);
