/**
 * CORE-1.B01: the staff → role backfill only touches staff who still work at
 * the school, and never reactivates a role row someone deactivated.
 */
import { RoleSyncService } from './role-sync.service';

const TENANT = 'aaaaaaaa-0000-4000-8000-000000000001';
const SCHOOL = 'bbbbbbbb-0000-4000-8000-000000000001';
const ctx = { tenantId: TENANT, userId: 'admin', jwtToken: 'jwt' } as never;

function staff(id: string, employmentStatus: string, extra: Record<string, unknown> = {}) {
  return {
    entityType: 'STAFF',
    staffId: id,
    userId: `user-${id}`,
    employmentStatus,
    schoolAssignments: [{ schoolId: SCHOOL, role: 'teacher', isPrimary: true, beginDate: '2024-01-01' }],
    ...extra,
  };
}

function setup(staffRows: unknown[], roleRows: Record<string, { isActive: boolean; role: string }> = {}) {
  const updates: Array<{ key: string; expression: string }> = [];
  const puts: Array<Record<string, unknown>> = [];
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    query: jest.fn().mockResolvedValue({ items: staffRows }),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => roleRows[key] ?? null),
    updateItem: jest.fn(async (_c: unknown, _t: string, key: string, expression: string) => {
      updates.push({ key, expression });
    }),
    putItem: jest.fn(async (_c: unknown, item: Record<string, unknown>) => {
      puts.push(item);
    }),
  };
  const svc = new RoleSyncService(ddb as never);
  return { svc, ddb, updates, puts };
}

describe('RoleSyncService.backfillFromStaff (CORE-1.B01)', () => {
  it('syncs active and on-leave staff', async () => {
    const { svc, puts } = setup([staff('a', 'active'), staff('b', 'on_leave')]);
    await expect(svc.backfillFromStaff(ctx)).resolves.toEqual({ synced: 2, skipped: 0, errors: 0 });
    expect(puts.map((p) => p.userId).sort()).toEqual(['user-a', 'user-b']);
  });

  it.each(['terminated', 'resigned', 'retired', 'suspended'])('skips %s staff and writes nothing for them', async (status) => {
    const { svc, puts, updates } = setup([staff('t', status)]);
    await expect(svc.backfillFromStaff(ctx)).resolves.toEqual({ synced: 0, skipped: 1, errors: 0 });
    expect(puts).toEqual([]);
    expect(updates).toEqual([]);
  });

  it('leaves an inactive role row inactive', async () => {
    const { svc, puts, updates } = setup([staff('a', 'active')], {
      [`USER#user-a#ROLE#${SCHOOL}`]: { isActive: false, role: 'Teacher' },
    });
    await expect(svc.backfillFromStaff(ctx)).resolves.toEqual({ synced: 0, skipped: 1, errors: 0 });
    expect(updates).toEqual([]);
    expect(puts).toEqual([]);
  });

  it('still skips staff without a login and ended assignments', async () => {
    const { svc, puts } = setup([
      staff('n', 'active', { userId: undefined }),
      staff('e', 'active', { schoolAssignments: [{ schoolId: SCHOOL, role: 'teacher', isPrimary: true, beginDate: '2024-01-01', endDate: '2025-01-01' }] }),
    ]);
    await expect(svc.backfillFromStaff(ctx)).resolves.toEqual({ synced: 0, skipped: 2, errors: 0 });
    expect(puts).toEqual([]);
  });
});
