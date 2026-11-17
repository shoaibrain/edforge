/**
 * CORE-5.B15 (LC-14): identity ends a guardian grant when the link goes.
 * Two children at the school, one unlinked → still Parent; both unlinked →
 * the grant is gone and a Parent-only row deactivates; a Teacher who was
 * also a parent keeps Teacher; a grant issued after the unlink is kept. The
 * change is audited with a system actor.
 */
import { RoleSyncService } from './role-sync.service';
import { MemoryRoleTable } from './memory-role-table.fixture';
import type { RoleAssignment } from '../common/entities/role-assignment.entity';
import type { PeopleAuditEntry } from '../common/entities/people-audit.entity';

const T = 'aaaaaaaa-0000-4000-8000-000000000001';
const S = 'bbbbbbbb-0000-4000-8000-000000000001';
const U = 'parent-1';
const KEY = `USER#${U}#ROLE#${S}`;
const admin = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const system = { tenantId: T, userId: 'system:guardian-unlinked', email: '', globalRole: 'TenantUser', jwtToken: '' } as never;
const later = () => new Date(Date.now() + 1000).toISOString();

const withFlag = (mode?: string) => {
  if (mode === undefined) delete process.env.CORE_FLAGS_JSON;
  else process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { grantsWrite: mode } });
};

function setup() {
  const table = new MemoryRoleTable();
  const audit = () => [...table.rows.values()].filter((r) => String(r.entityKey).startsWith('AUDIT#PEOPLE#')) as unknown as PeopleAuditEntry[];
  return { sync: new RoleSyncService(table as never), row: () => table.row(T, KEY) as RoleAssignment, audit, table };
}

const grants = (r: RoleAssignment) => (r.grants ?? []).map((g) => `${g.role}:${g.source}:${g.sourceId ?? ''}`).sort();

afterEach(() => withFlag(undefined));

describe('guardian grant ends with the link, grantsWrite on (CORE-5.B15)', () => {
  beforeEach(() => withFlag('on'));

  it('two children: unlinking one leaves Parent; unlinking both removes the grant and deactivates the row', async () => {
    const { sync, row, audit } = setup();
    await sync.assignSchoolRole(U, S, 'Parent', admin, 'child-1');
    await sync.assignSchoolRole(U, S, 'Parent', admin, 'child-2');
    expect(grants(row())).toEqual(['Parent:guardian:child-1', 'Parent:guardian:child-2']);

    await expect(sync.endGuardianGrant(U, S, 'child-1', 1, later(), system)).resolves.toBe('kept');
    expect(row()).toMatchObject({ isActive: true, role: 'Parent' });
    expect(grants(row())).toEqual(['Parent:guardian:child-2']);

    await expect(sync.endGuardianGrant(U, S, 'child-2', 0, later(), system)).resolves.toBe('removed');
    expect(row()).toMatchObject({ isActive: false, deactivationReason: 'guardian unlinked' });

    const ended = audit().filter((a) => a.action === 'ROLE_GUARDIAN_GRANT_ENDED');
    expect(ended).toHaveLength(2);
    expect(ended[0]).toMatchObject({ actor: { userId: 'system:guardian-unlinked', kind: 'system' }, subject: { userId: U, schoolId: S, studentId: 'child-1' }, reason: 'guardian unlinked' });
  });

  it('no linked child left removes every guardian grant at the school, and a legacy Parent grant', async () => {
    const { sync, row, table } = setup();
    table.rows.set(`${T}|${KEY}`, {
      tenantId: T, entityKey: KEY, entityType: 'ROLE_ASSIGNMENT', userId: U, schoolId: S, role: 'Parent', roles: ['Parent'], isActive: true,
      grants: [
        { role: 'Parent', source: 'guardian', sourceId: 'child-9', grantedBy: 'a', grantedAt: '2026-01-01T00:00:00.000Z' },
        { role: 'Parent', source: 'legacy', grantedBy: 'a', grantedAt: '2026-01-01T00:00:00.000Z' },
      ],
      assignedAt: 't', assignedBy: 'a', version: 1,
    });
    await expect(sync.endGuardianGrant(U, S, 'child-1', 0, later(), system)).resolves.toBe('removed');
    expect(row().isActive).toBe(false);
  });

  it('a Teacher who was also a parent keeps Teacher', async () => {
    const { sync, row } = setup();
    await sync.syncRoleAssignment(U, S, 'teacher', admin, 'staff-1');
    await sync.assignSchoolRole(U, S, 'Parent', admin, 'child-1');
    await expect(sync.endGuardianGrant(U, S, 'child-1', 0, later(), system)).resolves.toBe('removed');
    expect(row()).toMatchObject({ isActive: true, role: 'Teacher', roles: ['Teacher'] });
  });

  it('a grant issued after the unlink (a re-link racing the event) is kept', async () => {
    const { sync, row } = setup();
    const unlinkedAt = new Date(Date.now() - 60_000).toISOString();
    await sync.assignSchoolRole(U, S, 'Parent', admin, 'child-1');
    await expect(sync.endGuardianGrant(U, S, 'child-1', 0, unlinkedAt, system)).resolves.toBe('none');
    expect(row()).toMatchObject({ isActive: true, role: 'Parent' });
  });

  it('no row, or an inactive one, is nothing to do', async () => {
    const { sync } = setup();
    await expect(sync.endGuardianGrant(U, S, 'child-1', 0, later(), system)).resolves.toBe('none');
  });
});

describe('guardian grant ends with the link, grantsWrite off (CORE-5.B15)', () => {
  it('a Parent-only row deactivates once no linked child remains; with a child left it stays', async () => {
    const { sync, row } = setup();
    await sync.assignSchoolRole(U, S, 'Parent', admin, 'child-1');
    await expect(sync.endGuardianGrant(U, S, 'child-1', 1, later(), system)).resolves.toBe('kept');
    expect(row().isActive).toBe(true);
    await expect(sync.endGuardianGrant(U, S, 'child-1', 0, later(), system)).resolves.toBe('removed');
    expect(row().isActive).toBe(false);
  });

  it('a row whose role is not Parent is left alone', async () => {
    const { sync, row } = setup();
    await sync.syncRoleAssignment(U, S, 'teacher', admin, 'staff-1');
    await expect(sync.endGuardianGrant(U, S, 'child-1', 0, later(), system)).resolves.toBe('none');
    expect(row()).toMatchObject({ isActive: true, role: 'Teacher' });
  });
});
