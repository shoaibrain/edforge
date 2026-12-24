import { academicFlagOn } from '@app/common-utils';
import type { RequestContext } from '../common/entities/base.entity';
import type { DataScope } from '../common/services/data-scope.service';
import type { IdentityClientService } from '../common/services/identity-client.service';

/**
 * #2373 (design 2.0.2), with `acadAbsenceQueueRoles` on: the office sends
 * absence notes and works the WhatsApp queue (TenantAdmin, and a Staff member
 * whose staff record holds an office role at the school); the principal and
 * vice principal read the whole school's; a teacher reads only the notes of
 * students in their own classrooms. Any other Staff member (support, IT,
 * library, contractor) gets nothing. Off, the routes keep their students:edit
 * gate and the queue its tappers.
 */
export type AbsenceAccess = { send: boolean; students?: ReadonlySet<string> } | null;

/** Staff-record roles that make a `Staff` school role the office. The design's office persona is the office assistant. */
export const OFFICE_STAFF_ROLES: ReadonlySet<string> = new Set(['admin_staff']);
const GONE_STATUSES = new Set(['terminated', 'resigned', 'inactive']);
const SCHOOL_READERS = new Set(['Principal', 'VicePrincipal']);

export type OfficeStaffReader = Pick<IdentityClientService, 'getOwnStaffId' | 'getStaffIfExists'>;

export const absenceQueueRolesOn = (context: Pick<RequestContext, 'tenantId'>): Promise<boolean> => academicFlagOn('acadAbsenceQueueRoles', context.tenantId);

/**
 * Whether the caller's own staff record, read from identity with the caller's
 * token, holds an office role at the school and is still employed. Fails closed.
 */
export async function officeStaffAt(identity: OfficeStaffReader | undefined, schoolId: string, context: RequestContext): Promise<boolean> {
  if (!identity) return false;
  try {
    const { staffId } = await identity.getOwnStaffId(context.userId, context);
    if (!staffId) return false;
    const staff = await identity.getStaffIfExists(staffId, context);
    if (!staff || GONE_STATUSES.has((staff.employmentStatus ?? '').toLowerCase())) return false;
    const assignment = (staff.schoolAssignments ?? []).find((a) => a.schoolId === schoolId && !a.endDate);
    const role = assignment ? assignment.role ?? staff.role : staff.primarySchoolId === schoolId ? staff.role : undefined;
    return OFFICE_STAFF_ROLES.has(role ?? '');
  } catch {
    return false;
  }
}

/** What the caller's scope at the school may do with absence notes; null when nothing. */
export async function absenceAccess(scope: DataScope, isOffice: () => Promise<boolean>): Promise<AbsenceAccess> {
  const role = scope.role ?? '';
  if (role === 'TenantAdmin') return { send: true };
  if (role === 'Staff') return (await isOffice()) ? { send: true } : null;
  if (SCHOOL_READERS.has(role)) return { send: false };
  if (role === 'Teacher') return { send: false, students: new Set(scope.studentIds ?? []) };
  return null;
}
