import { SetMetadata } from '@nestjs/common';

export const ABSENCE_QUEUE_ACCESS_KEY = 'acad:absenceQueueAccess';

/**
 * #2373: with `acadAbsenceQueueRoles` on, a caller refused `students:edit` on
 * this route is let through when their role at the school is one of `roles`.
 * PermissionGuard grants nothing else; the messaging services then decide what
 * each role may do (the office sends, leaders and teachers read).
 */
export const AbsenceQueueAccess = (roles: readonly ('Staff' | 'Teacher')[]) => SetMetadata(ABSENCE_QUEUE_ACCESS_KEY, roles);
