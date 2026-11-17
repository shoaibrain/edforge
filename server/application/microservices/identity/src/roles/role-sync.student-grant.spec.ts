/**
 * CORE-11.B01 (POL-05): a student's own login loses its Student grant at a
 * school when access ends there (a transfer moved it, or the window closed).
 * A Student-only row deactivates; other roles on the row stay; a grant
 * issued after the end is kept. The change is audited with a system actor.
 */
import { RoleSyncService } from './role-sync.service';
import { MemoryRoleTable } from './memory-role-table.fixture';
import type { RoleAssignment } from '../common/entities/role-assignment.entity';
import type { PeopleAuditEntry } from '../common/entities/people-audit.entity';

const T = 'aaaaaaaa-0000-4000-8000-000000000001';
const S = 'bbbbbbbb-0000-4000-8000-000000000001';
const U = 'student-login-1';
const KEY = `USER#${U}#ROLE#${S}`;
const admin = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const system = { tenantId: T, userId: 'system:portal-access', email: '', globalRole: 'TenantUser', jwtToken: '' } as never;
const later = () => new Date(Date.now() + 1000).toISOString();

function setup() {
  const table = new MemoryRoleTable();
  const audit = () => [...table.rows.values()].filter((r) => String(r.entityKey).startsWith('AUDIT#PEOPLE#')) as unknown as PeopleAuditEntry[];
  return { sync: new RoleSyncService(table as never), row: () => table.row(T, KEY) as RoleAssignment, audit, table };
}

describe('student grant ends with access (CORE-11.B01)', () => {
  it('the student\'s grant goes and a Student-only row deactivates, audited as the system', async () => {
    const { sync, row, audit } = setup();
    await sync.assignSchoolRole(U, S, 'Student', admin, 'child-1');
    await expect(sync.endStudentGrant(U, S, 'child-1', later(), system)).resolves.toBe('removed');
    expect(row()).toMatchObject({ isActive: false, deactivationReason: 'student access ended' });
    const [ended] = audit().filter((a) => a.action === 'ROLE_STUDENT_GRANT_ENDED');
    expect(ended).toMatchObject({ actor: { userId: 'system:portal-access', kind: 'system' }, subject: { userId: U, schoolId: S, studentId: 'child-1' }, reason: 'student access ended' });
  });

  it('a legacy Student grant ends too; another student\'s grant does not', async () => {
    const { sync, row, table } = setup();
    table.rows.set(`${T}|${KEY}`, {
      tenantId: T, entityKey: KEY, entityType: 'ROLE_ASSIGNMENT', userId: U, schoolId: S, role: 'Student', roles: ['Student'], isActive: true,
      grants: [{ role: 'Student', source: 'legacy', grantedBy: 'a', grantedAt: '2026-01-01T00:00:00.000Z' }],
      assignedAt: 't', assignedBy: 'a', version: 1,
    });
    await expect(sync.endStudentGrant(U, S, 'child-1', later(), system)).resolves.toBe('removed');
    expect(row().isActive).toBe(false);

    const other = setup();
    await other.sync.assignSchoolRole(U, S, 'Student', admin, 'child-2');
    await expect(other.sync.endStudentGrant(U, S, 'child-1', later(), system)).resolves.toBe('none');
    expect(other.row()).toMatchObject({ isActive: true, role: 'Student' });
  });

  it('a Parent grant on the same row stays', async () => {
    const { sync, row } = setup();
    await sync.assignSchoolRole(U, S, 'Student', admin, 'child-1');
    await sync.assignSchoolRole(U, S, 'Parent', admin, 'sibling-1');
    await expect(sync.endStudentGrant(U, S, 'child-1', later(), system)).resolves.toBe('removed');
    expect(row()).toMatchObject({ isActive: true, role: 'Parent', roles: ['Parent'] });
  });

  it('a grant issued after the end (a re-enrollment racing the event) is kept; no row is nothing to do', async () => {
    const { sync, row } = setup();
    await expect(sync.endStudentGrant(U, S, 'child-1', later(), system)).resolves.toBe('none');
    const endedAt = new Date(Date.now() - 60_000).toISOString();
    await sync.assignSchoolRole(U, S, 'Student', admin, 'child-1');
    await expect(sync.endStudentGrant(U, S, 'child-1', endedAt, system)).resolves.toBe('none');
    expect(row()).toMatchObject({ isActive: true, role: 'Student' });
  });
});
