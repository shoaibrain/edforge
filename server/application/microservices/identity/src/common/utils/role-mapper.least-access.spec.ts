/** A job title alone never makes someone office staff. */
import { staffRoleToSchoolRole } from './role-mapper';
import { matchesPermission } from './permission-matcher';
import { DEFAULT_ROLE_PERMISSIONS, STAFF_SCHOOL_ROLES } from '../entities/role-assignment.entity';

const can = (role: 'Librarian' | 'Support', resource: string, action: string) =>
  DEFAULT_ROLE_PERMISSIONS[role].some((p) => matchesPermission(p, resource, action));

describe('least access by job title', () => {
  it.each([['librarian', 'Librarian'], ['contractor', 'Support'], ['it_staff', 'Support'], ['support_staff', 'Support']] as const)(
    '%s becomes %s', (title, role) => expect(staffRoleToSchoolRole(title)).toBe(role),
  );

  it('office staff are unchanged', () => expect(staffRoleToSchoolRole('admin_staff')).toBe('Staff'));

  it.each(['students', 'billing', 'attendance', 'classwork', 'inquiries', 'incidents'])('neither role reads %s', (resource) => {
    expect(can('Librarian', resource, 'view')).toBe(false);
    expect(can('Support', resource, 'view')).toBe(false);
  });

  it('only the librarian works the loan desk, and both end with employment', () => {
    expect(can('Librarian', 'library', 'edit')).toBe(true);
    expect(can('Librarian', 'library', 'manage')).toBe(false);
    expect(can('Support', 'library', 'view')).toBe(false);
    expect(STAFF_SCHOOL_ROLES.has('Librarian') && STAFF_SCHOOL_ROLES.has('Support')).toBe(true);
  });
});
