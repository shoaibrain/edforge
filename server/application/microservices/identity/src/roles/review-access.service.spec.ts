import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { MemoryRoleTable } from './memory-role-table.fixture';
import { ReviewAccessService } from './review-access.service';
import { RolesService, resolveRowPermissions } from './roles.service';
import type { RequestContext } from '../common/entities/base.entity';

class Table extends MemoryRoleTable {
  async query<X>(_c: unknown, tenantId: string, prefix: string): Promise<{ items: X[] }> {
    const items = [...this.rows.values()].filter((r) => r.tenantId === tenantId && String(r.entityKey).startsWith(prefix) && r.entityType === 'ROLE_ASSIGNMENT');
    return { items: structuredClone(items) as X[] };
  }
}

const T = 't1';
const admin: RequestContext = { userId: 'owner', tenantId: T, email: '', globalRole: 'TenantAdmin', jwtToken: 'x', username: 'owner' } as RequestContext;
const NOW = new Date('2026-12-23T12:00:00.000Z');
const inDays = (d: number) => new Date(NOW.getTime() + d * 86_400_000).toISOString();

function setup() {
  const table = new Table();
  table.rows.set(`${T}|USER#rev`, { tenantId: T, entityKey: 'USER#rev', entityType: 'USER', globalRole: 'TenantUser' });
  table.rows.set(`${T}|USER#adm`, { tenantId: T, entityKey: 'USER#adm', entityType: 'USER', globalRole: 'TenantAdmin' });
  table.rows.set(`${T}|SCHOOL#s1`, { tenantId: T, entityKey: 'SCHOOL#s1', entityType: 'SCHOOL' });
  const svc = new ReviewAccessService(table as any);
  svc.now = () => NOW;
  (svc as any).peopleAudit = { record: jest.fn() };
  return { table, svc };
}

describe('ReviewAccessService (#2395)', () => {
  it('locks the account first and grants Principal + Accountant, read-only, with the end time', async () => {
    const { table, svc } = setup();
    const out = await svc.grant('rev', { schoolId: 's1', expiresAt: inDays(2), reason: 'money check' }, admin);

    expect(table.row(T, 'USER#rev#ACCESS_LOCK')).toMatchObject({ entityType: 'ACCESS_LOCK', mode: 'read-only', lockedBy: 'owner' });
    const row = table.row(T, 'USER#rev#ROLE#s1');
    expect(row).toMatchObject({ role: 'Principal', roles: ['Principal', 'Accountant'], readOnly: true, isActive: true, expiresAt: inDays(2) });
    expect(out).toEqual({ userId: 'rev', readOnly: true, grants: [{ schoolId: 's1', expiresAt: inDays(2), active: true }] });
    expect((svc as any).peopleAudit.record).toHaveBeenCalledWith(admin, expect.objectContaining({ action: 'REVIEW_ACCESS_GRANTED', reason: 'money check' }));
  });

  it('reads what a principal and an accountant read together', async () => {
    const { table, svc } = setup();
    await svc.grant('rev', { schoolId: 's1', expiresAt: inDays(1), reason: 'r' }, admin);
    const perms = resolveRowPermissions(table.row(T, 'USER#rev#ROLE#s1'));
    expect(perms).toEqual(expect.arrayContaining(['billing:view', 'grades:view', 'payroll:view', 'expenses:view', 'students:view', 'exams:view']));
  });

  it('never counts as a principal in a school list: its row sits outside the ROLE# keys every member and leader list reads', async () => {
    const { table, svc } = setup();
    await svc.grant('rev', { schoolId: 's1', expiresAt: inDays(1), reason: 'r' }, admin);
    const row = table.row(T, 'USER#rev#ROLE#s1');
    expect(row.gsi3sk).toBe('REVIEW#USER#rev');
    expect(String(row.gsi3sk).startsWith('ROLE#')).toBe(false);
  });

  it('never reads health records or incidents, even beside a role that grants them', async () => {
    const { table, svc } = setup();
    await svc.grant('rev', { schoolId: 's1', expiresAt: inDays(1), reason: 'r' }, admin);
    const row = table.row(T, 'USER#rev#ROLE#s1');
    const perms = resolveRowPermissions({ ...row, roles: [...row.roles, 'Nurse'] });
    expect(perms.filter((p) => p.startsWith('health-records:') || p.startsWith('incidents:'))).toEqual([]);
    expect(resolveRowPermissions({ role: 'Nurse', roles: ['Nurse'] })).toEqual(expect.arrayContaining(['health-records:view']));
    expect(perms).toEqual(expect.arrayContaining(['billing:view', 'students:view']));
  });

  it('refuses an end time in the past or more than seven days away', async () => {
    const { svc } = setup();
    await expect(svc.grant('rev', { schoolId: 's1', expiresAt: inDays(-1), reason: 'r' }, admin)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.grant('rev', { schoolId: 's1', expiresAt: inDays(7.01), reason: 'r' }, admin)).rejects.toMatchObject({ response: { code: 'REVIEW_EXPIRY_TOO_LONG' } });
  });

  it('refuses an organization admin, the caller themself, an unknown user or school', async () => {
    const { svc } = setup();
    await expect(svc.grant('adm', { schoolId: 's1', expiresAt: inDays(1), reason: 'r' }, admin)).rejects.toBeInstanceOf(ConflictException);
    await expect(svc.grant('owner', { schoolId: 's1', expiresAt: inDays(1), reason: 'r' }, admin)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.grant('nobody', { schoolId: 's1', expiresAt: inDays(1), reason: 'r' }, admin)).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.grant('rev', { schoolId: 'nope', expiresAt: inDays(1), reason: 'r' }, admin)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses an account that holds any other role, so review access never rides on a working account', async () => {
    const { table, svc } = setup();
    table.rows.set(`${T}|USER#rev#ROLE#s2`, { tenantId: T, entityKey: 'USER#rev#ROLE#s2', entityType: 'ROLE_ASSIGNMENT', role: 'Teacher', isActive: false });
    await expect(svc.grant('rev', { schoolId: 's1', expiresAt: inDays(1), reason: 'r' }, admin)).rejects.toMatchObject({ response: { code: 'REVIEW_ACCOUNT_NOT_DEDICATED' } });
    expect(table.rows.has(`${T}|USER#rev#ACCESS_LOCK`)).toBe(false);
  });

  it('ending a grant stops its reads and leaves the account locked', async () => {
    const { table, svc } = setup();
    await svc.grant('rev', { schoolId: 's1', expiresAt: inDays(1), reason: 'r' }, admin);
    const out = await svc.end('rev', 's1', { reason: 'done' }, admin);
    expect(table.row(T, 'USER#rev#ROLE#s1')).toMatchObject({ isActive: false, deactivationReason: 'done' });
    expect(table.row(T, 'USER#rev#ACCESS_LOCK')).toMatchObject({ mode: 'read-only' });
    expect(out).toEqual({ userId: 'rev', readOnly: true, grants: [{ schoolId: 's1', expiresAt: inDays(1), active: false }] });
  });

  it('a grant past its end time reads as not active', async () => {
    const { svc } = setup();
    await svc.grant('rev', { schoolId: 's1', expiresAt: inDays(1), reason: 'r' }, admin);
    svc.now = () => new Date(NOW.getTime() + 2 * 86_400_000);
    expect((await svc.get('rev', admin)).grants[0].active).toBe(false);
  });

  it('ends only review rows', async () => {
    const { table, svc } = setup();
    table.rows.set(`${T}|USER#rev#ROLE#s1`, { tenantId: T, entityKey: 'USER#rev#ROLE#s1', entityType: 'ROLE_ASSIGNMENT', role: 'Teacher', isActive: true });
    await expect(svc.end('rev', 's1', { reason: 'x' }, admin)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('getUserPermissions marks a locked account read-only (#2395)', () => {
  it('sets readOnly on the answer and on each school', async () => {
    const { table, svc } = setup();
    // getUserPermissions reads the real clock, so this grant has to be live today.
    svc.now = () => new Date();
    await svc.grant('rev', { schoolId: 's1', expiresAt: new Date(Date.now() + 86_400_000).toISOString(), reason: 'r' }, admin);
    const roles = new RolesService(table as any, {} as any);
    (table as any).query = async () => ({ items: [table.row(T, 'USER#rev#ROLE#s1')] });
    const out = await roles.getUserPermissions('rev', { ...admin, userId: 'rev', globalRole: 'TenantUser' } as RequestContext);
    expect(out.readOnly).toBe(true);
    expect(out.schools[0]).toMatchObject({ schoolId: 's1', readOnly: true });
  });

  it('leaves an ordinary account without the flag', async () => {
    const table = new Table();
    table.rows.set(`${T}|USER#u#ROLE#s1`, { tenantId: T, entityKey: 'USER#u#ROLE#s1', entityType: 'ROLE_ASSIGNMENT', role: 'Teacher', roles: ['Teacher'], isActive: true, schoolId: 's1' });
    const roles = new RolesService(table as any, {} as any);
    (table as any).query = async () => ({ items: [table.row(T, 'USER#u#ROLE#s1')] });
    const out = await roles.getUserPermissions('u', { ...admin, userId: 'u', globalRole: 'TenantUser' } as RequestContext);
    expect(out.readOnly).toBeUndefined();
    expect(out.schools[0].readOnly).toBeUndefined();
  });
});
