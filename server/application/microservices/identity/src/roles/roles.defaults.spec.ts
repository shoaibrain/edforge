/**
 * CORE-4.B07: GET /roles/defaults returns the role-defaults matrix as it is
 * in code, for every school role.
 */
import { RolesAdminController } from './roles.controller';
import { DEFAULT_ROLE_PERMISSIONS } from '../common/entities/role-assignment.entity';

describe('GET /roles/defaults (CORE-4.B07)', () => {
  const got = new RolesAdminController({} as never).getRoleDefaults();

  it('equals DEFAULT_ROLE_PERMISSIONS, role by role', () => {
    expect(Object.fromEntries(got.roles.map((r) => [r.role, r.permissions]))).toEqual(DEFAULT_ROLE_PERMISSIONS);
  });

  it('covers every school role, and a caller cannot change the matrix through the response', () => {
    expect(got.roles.map((r) => r.role).sort()).toEqual(
      ['Accountant', 'Counselor', 'Librarian', 'Nurse', 'Parent', 'Principal', 'Staff', 'Student', 'Support', 'Teacher', 'TransportCrew', 'VicePrincipal'],
    );
    got.roles[0].permissions.push('everything:*');
    expect(DEFAULT_ROLE_PERMISSIONS[got.roles[0].role]).not.toContain('everything:*');
  });
});
