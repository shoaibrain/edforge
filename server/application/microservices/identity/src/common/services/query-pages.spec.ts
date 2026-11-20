/**
 * CORE-13.B01 (DATA-05) — reads that must see every row page through the
 * tenant partition: the expired-role cleanup, the staff → role backfill and
 * the legacy staff search no longer stop at the first page.
 */
import { Logger } from '@nestjs/common';
import { forEachQueryPage, queryEveryPage } from './query-pages';
import { RolesService } from '../../roles/roles.service';
import { RoleSyncService } from '../../roles/role-sync.service';
import { StaffService } from '../../staff/staff.service';

const T = 'tenant-1';
const S = 'school-1';
const ctx = { tenantId: T, userId: 'admin', jwtToken: 'j', globalRole: 'TenantAdmin' } as never;
const key = (n: number) => Buffer.from(JSON.stringify({ tenantId: T, entityKey: `K${n}` })).toString('base64');

/** A query fake that serves `pages` in order, each with a key to the next. */
function pagedQuery(pages: unknown[][]) {
  return jest.fn(async (_c: unknown, _t: string, _p: string, _f?: string, _v?: unknown, _n?: unknown, _l?: number, start?: Record<string, unknown>) => {
    const i = start ? Number(String(start.entityKey).slice(1)) : 0;
    return { items: pages[i], hasMore: i + 1 < pages.length, ...(i + 1 < pages.length && { lastEvaluatedKey: key(i + 1) }) };
  });
}

describe('query pages (CORE-13.B01)', () => {
  it('queryEveryPage follows every LastEvaluatedKey', async () => {
    const query = pagedQuery([[1, 2], [], [3]]);
    await expect(queryEveryPage({ query } as never, {} as never, T, 'P#')).resolves.toEqual([1, 2, 3]);
    expect(query).toHaveBeenCalledTimes(3);
    expect(query.mock.calls[2][7]).toEqual({ tenantId: T, entityKey: 'K2' });
  });

  it('forEachQueryPage stops when the visitor returns false', async () => {
    const query = pagedQuery([[1], [2], [3]]);
    const seen: unknown[] = [];
    await forEachQueryPage({ query } as never, {} as never, T, 'P#', undefined, undefined, (items) => { seen.push(...items); return seen.length < 2; });
    expect(seen).toEqual([1, 2]);
    expect(query).toHaveBeenCalledTimes(2);
  });
});

describe('callers read every page (CORE-13.B01)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'debug'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('the expired-role cleanup reaches an expired role on a later page', async () => {
    const past = '2020-01-01T00:00:00.000Z';
    const role = (userId: string, expiresAt?: string) => ({ entityType: 'ROLE_ASSIGNMENT', userId, schoolId: S, role: 'Teacher', isActive: true, ...(expiresAt && { expiresAt }) });
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      query: pagedQuery([[role('u1')], [], [role('u2', past)]]),
      updateItem: jest.fn().mockResolvedValue({ isActive: false }),
      putItem: jest.fn().mockResolvedValue(undefined),
    };
    const roles = new RolesService(ddb as never, {} as never);
    jest.spyOn((roles as unknown as { peopleAudit: { record: () => Promise<void> } }).peopleAudit, 'record').mockResolvedValue(undefined);
    await expect(roles.cleanupExpiredRoles(ctx)).resolves.toEqual({ deactivatedCount: 1, scannedCount: 2 });
    expect(ddb.updateItem.mock.calls[0][2]).toBe(`USER#u2#ROLE#${S}`);
  });

  it('the staff → role backfill syncs staff on every page', async () => {
    const staff = (id: string) => ({ entityType: 'STAFF', staffId: id, userId: `user-${id}`, employmentStatus: 'active', schoolAssignments: [{ schoolId: S, role: 'teacher', isPrimary: true, beginDate: '2024-01-01' }] });
    const puts: Array<Record<string, unknown>> = [];
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      query: pagedQuery([[staff('a')], [staff('b')]]),
      getItem: jest.fn().mockResolvedValue(null),
      updateItem: jest.fn().mockResolvedValue(undefined),
      putItem: jest.fn(async (_c: unknown, item: Record<string, unknown>) => { puts.push(item); }),
    };
    await expect(new RoleSyncService(ddb as never).backfillFromStaff(ctx)).resolves.toEqual({ synced: 2, skipped: 0, errors: 0 });
    expect(puts.filter((p) => p.entityType === 'ROLE_ASSIGNMENT').map((p) => p.userId).sort()).toEqual(['user-a', 'user-b']);
  });

  it('the legacy staff search finds a match past the first page, and stops once it has one more than the limit', async () => {
    const staff = (first: string) => ({ staffId: first, firstName: first, lastSurname: 'Rai', email: `${first}@example.test`, staffUniqueId: `SU-${first}` });
    const query = pagedQuery([[staff('Asha'), staff('Hari')], [staff('Sita')], [staff('Sitara')], [staff('Sitaram')]]);
    const svc = Object.create(StaffService.prototype) as StaffService;
    Object.assign(svc, { dynamoDBClient: { getClient: jest.fn().mockResolvedValue({}), query } });
    jest.spyOn(svc as unknown as { toStaffResponse: (s: unknown) => unknown }, 'toStaffResponse').mockImplementation((s) => s);
    const page = await svc.searchStaff('sita', ctx, 1);
    expect(page.items.map((s) => (s as { staffId: string }).staffId)).toEqual(['Sita']);
    expect(page.hasMore).toBe(true);
    expect(query).toHaveBeenCalledTimes(3);
  });
});
