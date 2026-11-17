/**
 * CORE-4.B02 (LC-05): role sync under flag `grantsWrite` (off · dual · on).
 * `off` writes as before; `dual` writes as before and keeps grants[] current;
 * `on` derives role/roles[] from the grants, so ending a staff assignment
 * leaves a guardian's Parent role.
 */
import { RoleSyncService } from './role-sync.service';
import type { RoleAssignment, RoleGrant } from '../common/entities/role-assignment.entity';

const T = 'aaaaaaaa-0000-4000-8000-000000000001';
const S = 'bbbbbbbb-0000-4000-8000-000000000001';
const U = 'user-1';
const KEY = `USER#${U}#ROLE#${S}`;
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

/** An in-memory identity table for the SET expressions RoleSyncService writes. */
class MemoryTable {
  readonly rows = new Map<string, Record<string, any>>();
  async getClient() {
    return {};
  }
  async getItem<X>(_c: unknown, tenantId: string, entityKey: string): Promise<X | null> {
    const r = this.rows.get(`${tenantId}|${entityKey}`);
    return r ? (structuredClone(r) as X) : null;
  }
  async putItem(_c: unknown, item: Record<string, any>) {
    this.rows.set(`${item.tenantId}|${item.entityKey}`, structuredClone(item));
  }
  async updateItem(_c: unknown, tenantId: string, entityKey: string, expr: string, values: Record<string, any>, _cond?: string, names: Record<string, string> = {}) {
    const row = { ...(this.rows.get(`${tenantId}|${entityKey}`) ?? { tenantId, entityKey }) };
    const parts: string[] = [];
    let depth = 0;
    let cur = '';
    for (const ch of expr.replace(/^SET\s+/i, '')) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
    }
    parts.push(cur);
    for (const part of parts) {
      const eq = part.indexOf('=');
      const lhs = part.slice(0, eq).trim();
      const rhs = part.slice(eq + 1).trim();
      const field = names[lhs] ?? lhs;
      const inc = rhs.match(/\+\s*(:\w+)$/);
      if (inc) row[field] = (row[field] ?? 0) + values[inc[1]];
      else row[field] = structuredClone(values[rhs]);
    }
    this.rows.set(`${tenantId}|${entityKey}`, row);
    return row;
  }
  async query<X>(_c: unknown, tenantId: string, prefix: string, _f: string, values: Record<string, any>): Promise<{ items: X[] }> {
    const items = [...this.rows.values()].filter((r) => r.tenantId === tenantId && String(r.entityKey).startsWith(prefix) && r.isActive === values[':isActive']);
    return { items: structuredClone(items) as X[] };
  }
  row(): RoleAssignment {
    return this.rows.get(`${T}|${KEY}`) as RoleAssignment;
  }
}

const withFlag = (mode?: string) => {
  if (mode === undefined) delete process.env.CORE_FLAGS_JSON;
  else process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { grantsWrite: mode } });
};

const AT = '2026-01-01T00:00:00.000Z';
const guardian: RoleGrant = { role: 'Parent', source: 'guardian', sourceId: 'link-1', grantedBy: 'admin-0', grantedAt: AT };

function seed(table: MemoryTable, over: Partial<RoleAssignment>) {
  table.rows.set(`${T}|${KEY}`, {
    tenantId: T, entityKey: KEY, entityType: 'ROLE_ASSIGNMENT', userId: U, schoolId: S,
    role: 'Parent', roles: ['Parent'], isActive: true, assignedAt: AT, assignedBy: 'admin-0', version: 1, ...over,
  });
}

const state = (r: RoleAssignment) => ({
  isActive: r.isActive,
  role: r.role,
  roles: r.roles,
  grants: (r.grants ?? []).map((g) => `${g.role}:${g.source}`).sort(),
});

afterEach(() => withFlag(undefined));

describe('role sync, grantsWrite off (CORE-4.B02)', () => {
  it.each([undefined, 'off'])('flag %s: writes as before and never touches grants', async (mode) => {
    withFlag(mode);
    const table = new MemoryTable();
    const sync = new RoleSyncService(table as never);
    await sync.syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    expect(table.row()).toMatchObject({ role: 'Teacher', roles: ['Teacher'], isActive: true });
    expect(table.row().grants).toBeUndefined();
    await sync.syncRoleAssignment(U, S, 'principal', ctx, 'staff-1');
    expect(table.row()).toMatchObject({ role: 'Principal', previousRole: 'Teacher' });
    await sync.deactivateRoleAssignment(U, S, 'staff_assignment_ended', ctx);
    expect(table.row().isActive).toBe(false);
    expect(table.row().grants).toBeUndefined();
  });
});

describe('role sync, grantsWrite dual (CORE-4.B02)', () => {
  beforeEach(() => withFlag('dual'));

  it('a new staff row carries its staff grant', async () => {
    const table = new MemoryTable();
    await new RoleSyncService(table as never).syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    expect(table.row().grants).toEqual([expect.objectContaining({ role: 'Teacher', source: 'staff', sourceId: 'staff-1', grantedBy: 'admin-1' })]);
  });

  it('writes role the old way, and records in grants what on would keep', async () => {
    const table = new MemoryTable();
    seed(table, { grants: [guardian] });
    const sync = new RoleSyncService(table as never);
    await sync.syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    expect(state(table.row())).toEqual({ isActive: true, role: 'Teacher', roles: ['Parent'], grants: ['Parent:guardian', 'Teacher:staff'] });
    await sync.deactivateRoleAssignment(U, S, 'staff_assignment_ended', ctx);
    expect(state(table.row())).toEqual({ isActive: false, role: 'Teacher', roles: ['Parent'], grants: ['Parent:guardian'] });
  });

  it('an unchanged role still turns a legacy row\'s grants into a staff grant', async () => {
    const table = new MemoryTable();
    seed(table, { role: 'Teacher', roles: ['Teacher'] });
    await new RoleSyncService(table as never).syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    expect(state(table.row()).grants).toEqual(['Teacher:staff']);
  });
});

describe('role sync, grantsWrite on (CORE-4.B02)', () => {
  beforeEach(() => withFlag('on'));

  it('a Parent who becomes a Teacher keeps Parent; Teacher is primary', async () => {
    const table = new MemoryTable();
    seed(table, { grants: [guardian] });
    await new RoleSyncService(table as never).syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    expect(state(table.row())).toEqual({ isActive: true, role: 'Teacher', roles: ['Teacher', 'Parent'], grants: ['Parent:guardian', 'Teacher:staff'] });
    expect(table.row().gsi3sk).toContain('Teacher');
  });

  it('ending employment leaves [Parent]; the row stays active', async () => {
    const table = new MemoryTable();
    seed(table, { grants: [guardian] });
    const sync = new RoleSyncService(table as never);
    await sync.syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    await sync.deactivateAllRoleAssignments(U, 'employment_terminated', ctx);
    expect(state(table.row())).toEqual({ isActive: true, role: 'Parent', roles: ['Parent'], grants: ['Parent:guardian'] });
    expect(table.row().previousRole).toBe('Teacher');
  });

  it('ending the last grant deactivates the row with the reason', async () => {
    const table = new MemoryTable();
    const sync = new RoleSyncService(table as never);
    await sync.syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    await sync.deactivateRoleAssignment(U, S, 'staff_assignment_ended', ctx);
    expect(table.row()).toMatchObject({ isActive: false, deactivationReason: 'staff_assignment_ended', grants: [] });
  });

  it('a legacy staff role is replaced by the staff sync (a demotion demotes); a legacy Parent is kept', async () => {
    const table = new MemoryTable();
    seed(table, { role: 'Principal', roles: ['Principal', 'Parent'] });
    await new RoleSyncService(table as never).syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    expect(state(table.row())).toEqual({ isActive: true, role: 'Teacher', roles: ['Teacher', 'Parent'], grants: ['Parent:legacy', 'Teacher:staff'] });
  });

  it('a repeated sync is a no-op that keeps the original grant date', async () => {
    const table = new MemoryTable();
    const sync = new RoleSyncService(table as never);
    await sync.syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    const before = structuredClone(table.row());
    await sync.syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    expect(table.row()).toEqual(before);
  });

  it('re-hiring after the row was emptied reactivates it without reviving the old role', async () => {
    const table = new MemoryTable();
    const sync = new RoleSyncService(table as never);
    await sync.syncRoleAssignment(U, S, 'principal', ctx, 'staff-1');
    await sync.deactivateRoleAssignment(U, S, 'staff_assignment_ended', ctx);
    await sync.syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    expect(state(table.row())).toEqual({ isActive: true, role: 'Teacher', roles: ['Teacher'], grants: ['Teacher:staff'] });
    expect(table.row()).toMatchObject({ reactivatedFrom: 'Principal', deactivatedAt: null });
  });

  it('a row without a version attribute still updates', async () => {
    const table = new MemoryTable();
    seed(table, { grants: [guardian], version: undefined });
    await new RoleSyncService(table as never).syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1');
    expect(table.row()).toMatchObject({ role: 'Teacher', version: 1 });
  });
});

describe('on → dual → on is consistent (CORE-4.B02)', () => {
  async function run(modes: string[]) {
    const table = new MemoryTable();
    seed(table, { grants: [guardian] });
    const sync = new RoleSyncService(table as never);
    const ops = [
      () => sync.syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1'),
      () => sync.syncRoleAssignment(U, S, 'principal', ctx, 'staff-1'),
      () => sync.deactivateRoleAssignment(U, S, 'staff_assignment_ended', ctx),
      () => sync.syncRoleAssignment(U, S, 'teacher', ctx, 'staff-1'),
    ];
    for (const [i, op] of ops.entries()) {
      withFlag(modes[i]);
      await op();
    }
    return state(table.row());
  }

  it('ends in the same row as running every step under on', async () => {
    const allOn = await run(['on', 'on', 'on', 'on']);
    expect(allOn).toEqual({ isActive: true, role: 'Teacher', roles: ['Teacher', 'Parent'], grants: ['Parent:guardian', 'Teacher:staff'] });
    expect(await run(['on', 'dual', 'dual', 'on'])).toEqual(allOn);
    expect(await run(['on', 'dual', 'on', 'on'])).toEqual(allOn);
  });
});
