/**
 * Maps Ed-Fi StaffRole values to ABAC SchoolRole values.
 *
 * StaffRole is the Ed-Fi aligned, snake_case role used in
 * Staff and StaffAssignment entities.
 * SchoolRole is the PascalCase role used in RoleAssignment
 * entities for frontend ABAC permission checks.
 */

import { StaffRole } from '../entities/staff.entity';
import { SchoolRole } from '../entities/base.entity';

const STAFF_TO_SCHOOL_ROLE: Record<StaffRole, SchoolRole> = {
  principal: 'Principal',
  vice_principal: 'VicePrincipal',
  teacher: 'Teacher',
  counselor: 'Counselor',
  nurse: 'Nurse',
  admin_staff: 'Staff',
  support_staff: 'Support',
  it_staff: 'Support',
  transport_crew: 'TransportCrew',
  librarian: 'Librarian',
  substitute: 'Teacher',
  contractor: 'Support',
};

export function staffRoleToSchoolRole(staffRole: StaffRole): SchoolRole {
  return STAFF_TO_SCHOOL_ROLE[staffRole] ?? 'Support';
}
