/**
 * CORE-4.B11 (DATA-01): role-sync changes record one people audit row each —
 * staff syncs, guardian and student grants, and the end of a staff assignment
 * or employment — and an unchanged re-sync records nothing.
 */
import { RoleSyncService } from './role-sync.service';
import { MemoryRoleTable } from './memory-role-table.fixture';
import type { PeopleAuditEntry } from '../common/entities/people-audit.entity';

const T = 'aaaaaaaa-0000-4000-8000-000000000001';
const S1 = 'bbbbbbbb-0000-4000-8000-000000000001';
const S2 = 'bbbbbbbb-0000-4000-8000-000000000002';
const U = 'user-1';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

const withFlag = (mode?: string) => {
  if (mode === undefined) delete process.env.CORE_FLAGS_JSON;
  else process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { grantsWrite: mode } });
};

function setup() {
  const table = new MemoryRoleTable();
  const sync = new RoleSyncService(table as never);
  const audit = () =>
    [...table.rows.values()].filter((r) => String(r.entityKey).startsWith('AUDIT#PEOPLE#')) as unknown as PeopleAuditEntry[];
  return { table, sync, audit };
}

afterEach(() => withFlag(undefined));

describe('people audit rows for role sync (CORE-4.B11)', () => {
  it('staff sync: a row on create and on role change, none for an unchanged re-sync', async () => {
    const { sync, audit } = setup();
    await sync.syncRoleAssignment(U, S1, 'teacher', ctx, 'staff-1');
    await sync.syncRoleAssignment(U, S1, 'teacher', ctx, 'staff-1');
    await sync.syncRoleAssignment(U, S1, 'principal', ctx, 'staff-1');
    const rows = audit();
    expect(rows.map((r) => r.action)).toEqual(['ROLE_SYNCED_FROM_STAFF', 'ROLE_SYNCED_FROM_STAFF']);
    expect(rows[0]).toMatchObject({
      actor: { userId: 'admin-1', kind: 'user' },
      target: { type: 'ROLE_ASSIGNMENT', id: `USER#${U}#ROLE#${S1}` },
      subject: { userId: U, schoolId: S1, staffId: 'staff-1' },
      after: { role: 'Teacher', isActive: true },
    });
    expect(rows[0].before).toBeUndefined();
    expect(rows[1]).toMatchObject({ before: { role: 'Teacher' }, after: { role: 'Principal' } });
  });

  it('a guardian grant names the child; a student grant names the student', async () => {
    const { sync, audit } = setup();
    await sync.assignSchoolRole(U, S1, 'Parent', ctx, 'student-1');
    await sync.assignSchoolRole('user-2', S1, 'Student', ctx, 'student-2');
    expect(audit().map((r) => [r.action, r.subject.studentId])).toEqual([
      ['ROLE_GRANTED_GUARDIAN', 'student-1'],
      ['ROLE_GRANTED_STUDENT', 'student-2'],
    ]);
  });

  it('ending employment records one row per school, with the reason', async () => {
    const { sync, audit } = setup();
    await sync.syncRoleAssignment(U, S1, 'teacher', ctx, 'staff-1');
    await sync.syncRoleAssignment(U, S2, 'counselor', ctx, 'staff-1');
    await sync.deactivateAllRoleAssignments(U, 'employment_terminated', ctx);
    const ended = audit().filter((r) => r.action === 'ROLE_ENDED_WITH_STAFF');
    expect(ended.map((r) => r.subject.schoolId).sort()).toEqual([S1, S2].sort());
    for (const r of ended) expect(r).toMatchObject({ reason: 'employment_terminated', before: { isActive: true }, after: { isActive: false } });
  });

  it('grantsWrite on: a terminated Teacher+Parent row shows [Teacher, Parent] → [Parent]', async () => {
    withFlag('on');
    const { sync, audit } = setup();
    await sync.syncRoleAssignment(U, S1, 'teacher', ctx, 'staff-1');
    await sync.assignSchoolRole(U, S1, 'Parent', ctx, 'student-1');
    await sync.deactivateAllRoleAssignments(U, 'employment_terminated', ctx);
    const [ended] = audit().filter((r) => r.action === 'ROLE_ENDED_WITH_STAFF');
    expect(ended).toMatchObject({ before: { roles: ['Teacher', 'Parent'], isActive: true }, after: { roles: ['Parent'], isActive: true } });
  });

  it('an audit failure never fails the sync', async () => {
    const { table, sync, audit } = setup();
    const put = table.putItem.bind(table);
    jest.spyOn(table, 'putItem').mockImplementation(async (c, item) => {
      if (String(item.entityKey).startsWith('AUDIT#PEOPLE#')) throw new Error('throttled');
      return put(c, item);
    });
    const write = jest.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
    await sync.syncRoleAssignment(U, S1, 'teacher', ctx, 'staff-1');
    write.mockRestore();
    expect(table.row(T, `USER#${U}#ROLE#${S1}`)).toMatchObject({ role: 'Teacher', isActive: true });
    expect(audit()).toEqual([]);
  });
});
