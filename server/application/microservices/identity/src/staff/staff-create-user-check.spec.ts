/**
 * CORE-7.B03 (DATA-07) — `POST /staff` with a `userId`: an unknown user, or
 * one already backing a staff record (by its back link or a legacy STAFF
 * row), is 400 and nothing is written; a valid one is linked both ways in
 * one write.
 *
 * #1592 P1 — the primary STAFF_ASSIGNMENT and its marker commit in the same
 * TransactWriteItems as the Staff row; a failed write is an error, never a
 * 201 with an empty Assignments tab.
 */
import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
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
    query: jest.fn().mockResolvedValue({ items: [{ entityType: 'ROLE_ASSIGNMENT', schoolId: 'school-9', role: 'Parent', isActive: true }] }),
    transactWrite: jest.fn(async () => {
      if (opts.linkFails) throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' });
    }),
  };
  const assignmentRow = { entityKey: 'STAFF#s#ASSIGN#a1', entityType: 'STAFF_ASSIGNMENT', id: 'a1', schoolId: '33333333-3333-4333-8333-333333333333', role: 'teacher', isPrimary: true, assignmentStatus: 'active', beginDate: '2026-04-01', createdAt: 'now' };
  const assignments = {
    createAssignment: jest.fn().mockResolvedValue(undefined),
    primaryAssignmentWrites: jest.fn(async () => ({
      assignment: assignmentRow,
      items: [
        { Put: { TableName: 'edforge-identity-basic', Item: assignmentRow, ConditionExpression: 'attribute_not_exists(entityKey)' } },
        { Put: { TableName: 'edforge-identity-basic', Item: { entityKey: 'STAFF#s#PRIMARY_ASSIGNMENT', assignmentId: 'a1' }, ConditionExpression: 'attribute_not_exists(entityKey)' } },
      ],
    })),
    announceCreated: jest.fn(),
  };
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
    expect(assignments.announceCreated).not.toHaveBeenCalled();
  });

  it('stores the preferred name and the subjects taught', async () => {
    const { svc, ddb } = build();
    await svc.createStaff({ ...(dto() as object), preferredName: 'Ramu', academicSubjects: ['mathematics'] } as never, ctx);
    const [, [put]] = ddb.transactWrite.mock.calls[0] as unknown as [unknown, Array<Record<string, any>>];
    expect(put.Put.Item).toMatchObject({ preferredName: 'Ramu', academicSubjects: ['mathematics'] });
  });

  it('a valid user: the staff row, the user\'s back link and the primary assignment are written together, then the role is synced', async () => {
    const { svc, ddb, roleSync, assignments } = build();
    const staff = await svc.createStaff(dto(), ctx);
    expect(ddb.transactWrite).toHaveBeenCalledTimes(1);
    const [, [put, update, assignment, marker, audit]] = ddb.transactWrite.mock.calls[0] as unknown as [unknown, Array<Record<string, any>>];
    expect(put.Put.Item).toMatchObject({ entityType: 'STAFF', userId: U, staffUniqueId: 'EMP-7' });
    expect(put.Put.Item.schoolAssignments).toEqual([expect.objectContaining({ schoolId: '33333333-3333-4333-8333-333333333333', isPrimary: true })]);
    expect(put.Put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(update.Update.Key).toEqual({ tenantId: T, entityKey: `USER#${U}` });
    expect(update.Update.ExpressionAttributeValues[':staffId']).toBe(staff.staffId);
    expect(update.Update.ConditionExpression).toBe(
      'attribute_exists(entityKey) AND (attribute_not_exists(staffId) OR staffId = :staffId) AND attribute_not_exists(#ver_cu) AND attribute_not_exists(#pk_cu) AND attribute_not_exists(#pv_cu)',
    );
    expect(assignment.Put.Item).toMatchObject({ entityType: 'STAFF_ASSIGNMENT', isPrimary: true });
    expect(marker.Put.Item).toMatchObject({ assignmentId: 'a1' });
    expect(audit.Put.Item).toMatchObject({
      action: 'STAFF_LOGIN_LINKED',
      subject: { userId: U, staffId: staff.staffId },
      before: { userId: null, staffId: null, roles: [{ schoolId: 'school-9', grants: [expect.objectContaining({ role: 'Parent', source: 'legacy' })] }] },
    });
    expect(ddb.putItem).not.toHaveBeenCalled();
    expect(assignments.createAssignment).not.toHaveBeenCalled();
    expect(assignments.announceCreated).toHaveBeenCalledTimes(1);
    expect(roleSync.syncRoleAssignment).toHaveBeenCalledWith(U, expect.any(String), 'teacher', ctx, staff.staffId);
  });

  it('a user linked meanwhile loses the condition → the same 400', async () => {
    const { svc } = build({ linkFails: true });
    const err = await svc.createStaff(dto(), ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'USER_ALREADY_LINKED' });
  });

  it('without a userId, the staff row and its primary assignment commit in one transaction', async () => {
    const { svc, ddb, assignments } = build();
    await svc.createStaff(dto({ userId: undefined }), ctx);
    expect(ddb.putItem).not.toHaveBeenCalled();
    expect(ddb.transactWrite).toHaveBeenCalledTimes(1);
    const [, items] = ddb.transactWrite.mock.calls[0] as unknown as [unknown, Array<Record<string, any>>];
    expect(items.map((i) => i.Put?.Item?.entityType ?? i.Put?.Item?.entityKey)).toEqual(['STAFF', 'STAFF_ASSIGNMENT', 'STAFF#s#PRIMARY_ASSIGNMENT']);
    expect(assignments.announceCreated).toHaveBeenCalledTimes(1);
  });

  it('#1592 — a write that fails leaves no 201: the request rejects and StaffAssigned is not announced', async () => {
    const { svc, ddb, assignments } = build();
    ddb.transactWrite.mockRejectedValueOnce(Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' }));
    await expect(svc.createStaff(dto({ userId: undefined }), ctx)).rejects.toThrow('throttled');
    expect(assignments.announceCreated).not.toHaveBeenCalled();
  });

  it('#1592 — a cancelled transaction without a user link is a 409, not a silent partial write', async () => {
    const { svc } = build({ linkFails: true });
    const err = await svc.createStaff(dto({ userId: undefined }), ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'STAFF_CREATE_CONFLICT' });
  });
});
