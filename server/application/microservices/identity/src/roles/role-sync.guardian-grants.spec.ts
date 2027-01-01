/**
 * CORE-4.B04 (LC-05): parent and student provisioning write `guardian` and
 * `student` grants. A Teacher granted Parent keeps Teacher, and a
 * Parent+Teacher whose employment ends keeps Parent.
 */
import { Logger } from '@nestjs/common';
import { RoleSyncService } from './role-sync.service';
import { MemoryRoleTable } from './memory-role-table.fixture';
import type { RoleAssignment } from '../common/entities/role-assignment.entity';

const T = 'aaaaaaaa-0000-4000-8000-000000000001';
const S = 'bbbbbbbb-0000-4000-8000-000000000001';
const U = 'user-1';
const KEY = `USER#${U}#ROLE#${S}`;
const AT = '2026-01-01T00:00:00.000Z';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

function setup(seed?: Partial<RoleAssignment>) {
  const table = new MemoryRoleTable();
  if (seed) {
    table.rows.set(`${T}|${KEY}`, {
      tenantId: T, entityKey: KEY, entityType: 'ROLE_ASSIGNMENT', userId: U, schoolId: S,
      role: 'Teacher', roles: ['Teacher'], isActive: true, assignedAt: AT, assignedBy: 'admin-0', version: 1, ...seed,
    });
  }
  return { sync: new RoleSyncService(table as never), row: () => table.row(T, KEY) };
}

const state = (r: RoleAssignment) => ({
  isActive: r.isActive,
  role: r.role,
  roles: r.roles,
  grants: (r.grants ?? []).map((g) => `${g.role}:${g.source}${g.sourceId ? `:${g.sourceId}` : ''}`).sort(),
});

describe('guardian and student grants (CORE-4.B04)', () => {
  it('a Teacher granted parent access keeps Teacher', async () => {
    const { sync, row } = setup();
    await sync.syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    await sync.assignSchoolRole(U, S, 'Parent', ctx, 'student-1');
    expect(state(row())).toEqual({
      isActive: true, role: 'Teacher', roles: ['Teacher', 'Parent'],
      grants: ['Parent:guardian:student-1', 'Teacher:staff:staff-1'],
    });
  });

  it('a Parent+Teacher whose employment ends keeps Parent', async () => {
    const { sync, row } = setup();
    await sync.syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    await sync.assignSchoolRole(U, S, 'Parent', ctx, 'student-1');
    await sync.deactivateAllRoleAssignments(U, 'employment_terminated', ctx);
    expect(state(row())).toEqual({ isActive: true, role: 'Parent', roles: ['Parent'], grants: ['Parent:guardian:student-1'] });
  });

  it('a guardian of two children holds one grant per child; repeating a child changes nothing', async () => {
    const { sync, row } = setup();
    await sync.assignSchoolRole(U, S, 'Parent', ctx, 'student-1');
    await sync.assignSchoolRole(U, S, 'Parent', ctx, 'student-2');
    const before = structuredClone(row());
    await sync.assignSchoolRole(U, S, 'Parent', ctx, 'student-1');
    expect(row()).toEqual(before);
    expect(state(row())).toEqual({ isActive: true, role: 'Parent', roles: ['Parent'], grants: ['Parent:guardian:student-1', 'Parent:guardian:student-2'] });
  });

  it('a guardian grant replaces a legacy Parent and leaves a legacy Teacher', async () => {
    const { sync, row } = setup({ role: 'Teacher', roles: ['Teacher', 'Parent'] });
    await sync.assignSchoolRole(U, S, 'Parent', ctx, 'student-1');
    expect(state(row()).grants).toEqual(['Parent:guardian:student-1', 'Teacher:legacy']);
  });

  it('a student row holds one Student grant; re-provisioning replaces it', async () => {
    const { sync, row } = setup();
    await sync.assignSchoolRole(U, S, 'Student', ctx, 'student-1');
    await sync.assignSchoolRole(U, S, 'Student', ctx, 'student-9');
    expect(state(row())).toEqual({ isActive: true, role: 'Student', roles: ['Student'], grants: ['Student:student:student-9'] });
  });

  it('linked to two children then unlinked from the first: Parent stays, holding only the second child', async () => {
    const { sync, row } = setup();
    await sync.assignSchoolRole(U, S, 'Parent', ctx, 'student-1');
    await sync.assignSchoolRole(U, S, 'Parent', ctx, 'student-2');
    const unlinkedAt = new Date(Date.now() + 1000).toISOString();
    await expect(sync.endGuardianGrant(U, S, 'student-1', 1, unlinkedAt, ctx)).resolves.toBe('kept');
    expect(state(row())).toEqual({ isActive: true, role: 'Parent', roles: ['Parent'], grants: ['Parent:guardian:student-2'] });
  });

  it('a failed grant write is thrown, not swallowed (parent-accounts answers PARENT_ROLE_WRITE_FAILED; consumers retry)', async () => {
    const table = new MemoryRoleTable();
    jest.spyOn(table, 'getItem').mockRejectedValueOnce(new Error('ddb down'));
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    await expect(new RoleSyncService(table as never).assignSchoolRole(U, S, 'Parent', ctx, 'student-1')).rejects.toThrow('ddb down');
  });

  it('an unlink leaves a marker even with no grant to end; only a link made after it grants', async () => {
    const { sync, row } = setup();
    const linkedAt = '2026-01-01T00:00:00.000Z';
    const unlinkedAt = '2026-01-01T00:00:05.000Z';
    await expect(sync.guardianEndedSince(U, S, 'student-1', linkedAt, ctx)).resolves.toBe(false);
    await expect(sync.endGuardianGrant(U, S, 'student-1', 0, unlinkedAt, ctx)).resolves.toBe('none');
    expect(row()).toBeUndefined();
    await expect(sync.guardianEndedSince(U, S, 'student-1', linkedAt, ctx)).resolves.toBe(true);
    await expect(sync.guardianEndedSince(U, S, 'student-2', linkedAt, ctx)).resolves.toBe(false);
    await expect(sync.guardianEndedSince(U, S, 'student-1', '2026-01-01T00:00:09.000Z', ctx)).resolves.toBe(false);
  });

  it('revoking a late grant ends only that child\'s grant and keeps the other child\'s', async () => {
    const { sync, row } = setup();
    await sync.assignSchoolRole(U, S, 'Parent', ctx, 'student-1');
    await sync.assignSchoolRole(U, S, 'Parent', ctx, 'student-2');
    await expect(sync.revokeGuardianGrant(U, S, 'student-1', ctx)).resolves.toBe('kept');
    expect(state(row()).grants).toEqual(['Parent:guardian:student-2']);
    await expect(sync.revokeGuardianGrant(U, S, 'student-2', ctx)).resolves.toBe('removed');
    expect(row().isActive).toBe(false);
  });

  it('GUARDIAN_END marker is monotonic (an older out-of-order unlink never rolls back a newer one) and read strongly consistently', async () => {
    const table = new MemoryRoleTable();
    const getSpy = jest.spyOn(table, 'getItem');
    const updateSpy = jest.spyOn(table, 'updateItem');
    const sync = new RoleSyncService(table as never);
    const t1 = '2026-01-01T00:00:01.000Z';
    const t2 = '2026-01-01T00:00:05.000Z';
    const t3 = '2026-01-01T00:00:10.000Z';

    await sync.endGuardianGrant(U, S, 'student-1', 0, t3, ctx);
    // Out-of-order older unlink arrives after t3: must NOT move unlinkedAt back to t1.
    await sync.endGuardianGrant(U, S, 'student-1', 0, t1, ctx);

    await expect(sync.guardianEndedSince(U, S, 'student-1', t2, ctx)).resolves.toBe(true);
    expect(getSpy).toHaveBeenLastCalledWith(expect.anything(), T, `GUARDIAN_END#${U}#${S}#student-1`, true);
    expect(updateSpy.mock.calls[0][5]).toBe('attribute_not_exists(unlinkedAt) OR unlinkedAt < :unlinkedAt');

    // Concurrent ConditionalCheckFailedException from a racing newer unlink is treated as a no-op.
    const cfe = Object.assign(new Error('cond'), { name: 'ConditionalCheckFailedException' });
    updateSpy.mockRejectedValueOnce(cfe);
    await expect(sync.endGuardianGrant(U, S, 'student-1', 0, '2026-01-01T00:00:20.000Z', ctx)).resolves.toBe('none');

    // Non-canonical timestamps (missing ms or non-UTC offset) are canonicalized to fixed-width UTC ISO-8601
    // so DynamoDB UTF-8 string `<` matches chronological order.
    await sync.endGuardianGrant(U, S, 'student-2', 0, '2026-01-01T05:45:10+05:45', ctx);
    expect(updateSpy.mock.calls[updateSpy.mock.calls.length - 1][4][':unlinkedAt']).toBe('2026-01-01T00:00:10.000Z');
    await sync.endGuardianGrant(U, S, 'student-2', 0, '2026-01-01T00:00:10.500Z', ctx);
    expect(updateSpy.mock.calls[updateSpy.mock.calls.length - 1][4][':unlinkedAt']).toBe('2026-01-01T00:00:10.500Z');
  });
});
