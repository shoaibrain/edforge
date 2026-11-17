/**
 * CORE-4.B10 (DATA-01): every role write records one people audit row in the
 * tenant partition (`AUDIT#PEOPLE#<ts>#<id>`): actor, target, before/after of
 * the access fields, reason and correlation id. A failed audit write never
 * fails the role write and is counted.
 */
import { RolesService } from './roles.service';
import { MemoryRoleTable } from './memory-role-table.fixture';
import { runWithLogContext } from '@app/logger';
import type { PeopleAuditEntry } from '../common/entities/people-audit.entity';

const T = 'aaaaaaaa-0000-4000-8000-000000000001';
const S = 'bbbbbbbb-0000-4000-8000-000000000001';
const U = 'user-1';
const admin = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

function setup() {
  const table = new MemoryRoleTable();
  const roles = new RolesService(table as never, { publishSchoolRoleChanged: jest.fn().mockResolvedValue(undefined) } as never);
  // In write order: the table keeps insertion order, while two rows in the same
  // millisecond sort by their random ids.
  const audit = () =>
    [...table.rows.values()].filter((r) => String(r.entityKey).startsWith('AUDIT#PEOPLE#')) as unknown as PeopleAuditEntry[];
  return { table, roles, audit };
}

describe('people audit rows for role writes (CORE-4.B10)', () => {
  it('one row per mutation, with action, actor, target and before/after', async () => {
    const { roles, audit } = setup();
    await roles.assignRole(U, { schoolId: S, role: 'Teacher' }, admin);
    await roles.assignRole(U, { schoolId: S, role: 'Counselor' }, admin);
    await roles.changeRole(U, S, { newRole: 'Staff' }, admin);
    await roles.updateRole(U, S, { departmentId: 'd1' }, admin);
    await roles.deactivateRole(U, S, { reason: 'left the school' }, admin);
    await roles.assignRole(U, { schoolId: S, role: 'Teacher' }, admin);

    const rows = audit();
    expect(rows.map((r) => r.action)).toEqual(['ROLE_ASSIGNED', 'ROLE_ADDED', 'ROLE_CHANGED', 'ROLE_UPDATED', 'ROLE_DEACTIVATED', 'ROLE_REACTIVATED']);
    for (const r of rows) {
      expect(r).toMatchObject({
        tenantId: T,
        entityType: 'PEOPLE_AUDIT',
        actor: { userId: 'admin-1', kind: 'user' },
        target: { type: 'ROLE_ASSIGNMENT', id: `USER#${U}#ROLE#${S}` },
        subject: { userId: U, schoolId: S },
      });
      expect(r.entityKey).toBe(`AUDIT#PEOPLE#${r.occurredAt}#${r.auditId}`);
    }
    expect(rows[0].before).toBeUndefined();
    expect(rows[0].after).toMatchObject({ role: 'Teacher', isActive: true });
    expect(rows[1].before).toMatchObject({ roles: ['Teacher'] });
    expect(rows[1].after).toMatchObject({ roles: ['Teacher', 'Counselor'] });
    expect(rows[2].before).toMatchObject({ role: 'Teacher' });
    expect(rows[2].after).toMatchObject({ role: 'Counselor' });
    expect(rows[3].after).toMatchObject({ departmentId: 'd1' });
    expect(rows[4]).toMatchObject({ reason: 'left the school', before: { isActive: true }, after: { isActive: false } });
  });

  it('an update that changes nothing writes no row', async () => {
    const { roles, audit } = setup();
    await roles.assignRole(U, { schoolId: S, role: 'Teacher' }, admin);
    await roles.updateRole(U, S, {}, admin);
    expect(audit().map((r) => r.action)).toEqual(['ROLE_ASSIGNED']);
  });

  it('the expiry cleanup records a system row per expired role', async () => {
    const { table, roles, audit } = setup();
    await roles.assignRole(U, { schoolId: S, role: 'Teacher', expiresAt: '2020-01-01T00:00:00.000Z' }, admin);
    expect(table.row(T, `USER#${U}#ROLE#${S}`).expiresAt).toBe('2020-01-01T00:00:00.000Z');
    await roles.cleanupExpiredRoles(admin);
    expect(audit().at(-1)).toMatchObject({ action: 'ROLE_EXPIRED', actor: { userId: 'SYSTEM_CLEANUP', kind: 'system' }, reason: 'expired' });
  });

  it('carries the request\'s correlation id', async () => {
    const { roles, audit } = setup();
    await runWithLogContext({ correlationId: 'corr-1', requestStartTime: 0 } as never, () => roles.assignRole(U, { schoolId: S, role: 'Teacher' }, admin));
    expect(audit()[0].correlationId).toBe('corr-1');
  });

  it('a failed audit write does not fail the role write, and is counted', async () => {
    const { table, roles, audit } = setup();
    const put = table.putItem.bind(table);
    jest.spyOn(table, 'putItem').mockImplementation(async (c, item) => {
      if (String(item.entityKey).startsWith('AUDIT#PEOPLE#')) throw new Error('ProvisionedThroughputExceededException');
      return put(c, item);
    });
    const lines: string[] = [];
    const write = jest.spyOn(process.stdout, 'write').mockImplementation(((l: string) => { lines.push(String(l)); return true; }) as never);
    await expect(roles.assignRole(U, { schoolId: S, role: 'Teacher' }, admin)).resolves.toMatchObject({ role: 'Teacher' });
    write.mockRestore();
    expect(audit()).toEqual([]);
    expect(lines.some((l) => l.includes('"PeopleAuditWriteFailure":1') && l.includes('"Action":"ROLE_ASSIGNED"'))).toBe(true);
  });
});
