/**
 * CORE-4.B12 (DATA-01): account changes record people audit rows (`USER`
 * target): update, disable/enable, soft delete and global-role change, plus a
 * row per role the delete or the re-enable cascades.
 */
import { UsersService } from './users.service';
import { MemoryRoleTable } from '../roles/memory-role-table.fixture';
import type { PeopleAuditEntry } from '../common/entities/people-audit.entity';

const T = 'tenant-123';
const S = 'bbbbbbbb-0000-4000-8000-000000000001';
const U = 'user-123';
const ctx = { userId: 'admin-user-id', tenantId: T, email: 'a@x.test', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

function setup() {
  const table = new MemoryRoleTable();
  table.rows.set(`${T}|USER#${U}`, {
    tenantId: T, entityKey: `USER#${U}`, entityType: 'USER', userId: U, email: 'person@x.test', cognitoUsername: 'person@x.test',
    firstName: 'Asha', lastName: 'Rai', globalRole: 'TenantUser', status: 'active', version: 1,
  });
  table.rows.set(`${T}|USER#${U}#ROLE#${S}`, {
    tenantId: T, entityKey: `USER#${U}#ROLE#${S}`, entityType: 'ROLE_ASSIGNMENT', userId: U, schoolId: S,
    role: 'Teacher', roles: ['Teacher'], isActive: true, assignedAt: 't', assignedBy: 'a', version: 1,
  });
  const events = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn().mockResolvedValue(undefined)) });
  const analytics = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : jest.fn()) });
  const auth = { invalidateAllUserSessions: jest.fn().mockResolvedValue({ revokedCount: 2 }) };
  const users = new UsersService(table as never, events as never, auth as never, {} as never, {} as never, analytics as never, analytics as never);
  const audit = () =>
    [...table.rows.values()].filter((r) => String(r.entityKey).startsWith('AUDIT#PEOPLE#')) as unknown as PeopleAuditEntry[];
  return { table, users, audit };
}

describe('people audit rows for user writes (CORE-4.B12)', () => {
  it('disabling records USER_DISABLED with the status before and after', async () => {
    const { users, audit } = setup();
    await users.updateUser(U, { status: 'suspended' } as never, ctx);
    expect(audit()).toEqual([
      // CORE-9.B01 — the suspension ends the user's sessions (always, since 10.B99).
      expect.objectContaining({ action: 'ACCESS_REVOKED', target: { type: 'USER', id: U }, after: { sessionsRevoked: 2 }, reason: 'user_suspended' }),
      expect.objectContaining({
        action: 'USER_DISABLED',
        actor: { userId: 'admin-user-id', kind: 'user' },
        target: { type: 'USER', id: U },
        subject: { userId: U },
        before: expect.objectContaining({ status: 'active', globalRole: 'TenantUser' }),
        after: expect.objectContaining({ status: 'suspended' }),
      }),
    ]);
  });

  it('a name change is USER_UPDATED', async () => {
    const { users, audit } = setup();
    await users.updateUser(U, { firstName: 'Asmita' } as never, ctx);
    expect(audit()).toEqual([expect.objectContaining({ action: 'USER_UPDATED', after: expect.objectContaining({ fieldsChanged: ['firstName'] }) })]);
    expect(JSON.stringify(audit())).not.toMatch(/Asha|Asmita|person@x/);
  });

  it('a soft delete records the role it cascades off and the account; re-enabling records both back', async () => {
    const { users, audit } = setup();
    await users.deleteUser(U, ctx);
    expect(audit().map((r) => [r.action, r.target.type, r.reason])).toEqual([
      ['ROLE_DEACTIVATED', 'ROLE_ASSIGNMENT', 'User deactivated'],
      ['ACCESS_REVOKED', 'USER', 'user_deleted'],
      ['USER_DEACTIVATED', 'USER', undefined],
    ]);
    await users.updateUser(U, { status: 'active' } as never, ctx);
    expect(audit().slice(3).map((r) => [r.action, r.target.type])).toEqual([
      ['ROLE_REACTIVATED', 'ROLE_ASSIGNMENT'],
      ['USER_ENABLED', 'USER'],
    ]);
  });

  it('a global role change records before and after, and the sessions it revoked', async () => {
    const { users, audit } = setup();
    await users.changeGlobalRole(U, 'TenantAdmin' as never, ctx);
    expect(audit()).toEqual([
      expect.objectContaining({
        action: 'USER_GLOBAL_ROLE_CHANGED',
        before: expect.objectContaining({ globalRole: 'TenantUser' }),
        after: expect.objectContaining({ globalRole: 'TenantAdmin' }),
        reason: '2 session(s) revoked',
      }),
    ]);
  });
});
