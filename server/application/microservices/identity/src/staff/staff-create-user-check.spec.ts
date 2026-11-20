/**
 * CORE-7.B03 (DATA-07) — `POST /staff` with a `userId`: an unknown user, or
 * one already backing a staff record (by its back link or a legacy STAFF
 * row), is 400 and nothing is written; a valid one is linked both ways in
 * one write.
 */
import { BadRequestException, Logger } from '@nestjs/common';
import { StaffService } from './staff.service';

const T = 'tenant-1';
const U = '44444444-4444-4444-8444-444444444444';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const dto = (over: Record<string, unknown> = {}) => ({
  staffUniqueId: 'EMP-7', firstName: 'Ram', lastSurname: 'KC', email: 'ram@example.test', primarySchoolId: '33333333-3333-4333-8333-333333333333',
  role: 'teacher', employmentType: 'full_time', hireDate: '2026-04-01', userId: U, ...over,
}) as never;

function build(opts: { user?: Record<string, unknown> | null; legacyStaff?: Record<string, unknown>; linkFails?: boolean } = {}) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'edforge-identity-basic',
    queryGSI: jest.fn().mockResolvedValue({ items: [] }),
    firstMatch: jest.fn(async (_c: unknown, _t: string, _p: string, o: { expressionAttributeValues: Record<string, unknown> }) =>
      (':userId' in o.expressionAttributeValues ? opts.legacyStaff : undefined)),
    getItem: jest.fn(async () => (opts.user === undefined ? { userId: U } : opts.user)),
    putItem: jest.fn().mockResolvedValue(undefined),
    transactWrite: jest.fn(async () => {
      if (opts.linkFails) throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' });
    }),
  };
  const assignments = { createAssignment: jest.fn().mockResolvedValue(undefined) };
  const roleSync = { syncRoleAssignment: jest.fn().mockResolvedValue(undefined) };
  const events = { publishEvent: jest.fn().mockResolvedValue(undefined) };
  const analytics = { emitUserCreated: jest.fn() };
  const svc = new StaffService(ddb as never, events as never, {} as never, assignments as never, roleSync as never, analytics as never);
  return { svc, ddb, roleSync, assignments };
}

describe('createStaff validates userId (CORE-7.B03)', () => {
  beforeEach(() => { for (const l of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['unknown in the tenant', 'USER_NOT_FOUND', { user: null }],
    ['already backing a staff record', 'USER_ALREADY_LINKED', { user: { userId: U, staffId: 'staff-other' } }],
    ['named by a legacy staff row without the back link', 'USER_ALREADY_LINKED', { user: { userId: U }, legacyStaff: { staffId: 'staff-legacy', userId: U } }],
  ])('a user %s → 400 %s, nothing written', async (_n, code, opts) => {
    const { svc, ddb, assignments } = build(opts);
    const err = await svc.createStaff(dto(), ctx).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code });
    expect(ddb.putItem).not.toHaveBeenCalled();
    expect(ddb.transactWrite).not.toHaveBeenCalled();
    expect(assignments.createAssignment).not.toHaveBeenCalled();
  });

  it('a valid user: the staff row and the user\'s back link are written together, then the role is synced', async () => {
    const { svc, ddb, roleSync } = build();
    const staff = await svc.createStaff(dto(), ctx);
    const [, [put, update]] = ddb.transactWrite.mock.calls[0] as unknown as [unknown, Array<Record<string, any>>];
    expect(put.Put.Item).toMatchObject({ entityType: 'STAFF', userId: U, staffUniqueId: 'EMP-7' });
    expect(put.Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(update.Update.Key).toEqual({ tenantId: T, entityKey: `USER#${U}` });
    expect(update.Update.ExpressionAttributeValues[':staffId']).toBe(staff.staffId);
    expect(update.Update.ConditionExpression).toBe('attribute_exists(entityKey) AND (attribute_not_exists(staffId) OR staffId = :staffId)');
    expect(ddb.putItem).not.toHaveBeenCalled();
    expect(roleSync.syncRoleAssignment).toHaveBeenCalledWith(U, expect.any(String), 'teacher', ctx, staff.staffId);
  });

  it('a user linked meanwhile loses the condition → the same 400', async () => {
    const { svc } = build({ linkFails: true });
    const err = await svc.createStaff(dto(), ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'USER_ALREADY_LINKED' });
  });

  it('without a userId, a plain put as before', async () => {
    const { svc, ddb } = build();
    await svc.createStaff(dto({ userId: undefined }), ctx);
    expect(ddb.putItem).toHaveBeenCalledTimes(1);
    expect(ddb.transactWrite).not.toHaveBeenCalled();
    expect(ddb.getItem).not.toHaveBeenCalled();
  });
});
