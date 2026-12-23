import { academicFlagOn } from '@app/common-utils';
import type { DataScope } from '../common/services/data-scope.service';

/**
 * #2373 (design 2.0.2), with `acadAbsenceQueueRoles` on: the office sends
 * absence notes and works the WhatsApp queue (TenantAdmin, Staff); the
 * principal and vice principal read the whole school's; a teacher reads only
 * the notes of students in their own classrooms. Off, the routes keep their
 * students:edit gate and the queue its tappers.
 */
export type AbsenceAccess = { send: boolean; students?: ReadonlySet<string> } | null;

const SENDERS = new Set(['TenantAdmin', 'Staff']);
const SCHOOL_READERS = new Set(['Principal', 'VicePrincipal']);

export const absenceQueueRolesOn = (tenantId: string): Promise<boolean> => academicFlagOn('acadAbsenceQueueRoles', tenantId);

/** What the caller's scope at the school may do with absence notes; null when nothing. */
export function absenceAccess(scope: DataScope): AbsenceAccess {
  const role = scope.role ?? '';
  if (SENDERS.has(role)) return { send: true };
  if (SCHOOL_READERS.has(role)) return { send: false };
  if (role === 'Teacher') return { send: false, students: new Set(scope.studentIds ?? []) };
  return null;
}
