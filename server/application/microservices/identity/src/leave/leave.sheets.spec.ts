/** #2696 — reopen an answered request, and cover per date, classroom and period. */
import { LeaveService } from './leave.service';
import type { RequestContext } from '../common/entities/base.entity';

const ctx = { userId: 'head', tenantId: 't', email: 'head@school.test', globalRole: 'TenantUser', jwtToken: 'j' } as RequestContext;
const staff = (staffId: string) => ({
  tenantId: 't', staffId, firstName: 'F', lastSurname: staffId, primarySchoolId: 'sch', schoolAssignments: [], status: 'active', employmentStatus: 'active',
});
const leave = (extra: Record<string, unknown> = {}) => ({
  tenantId: 't', leaveId: 'l1', staffId: 'absent', schoolId: 'sch', status: 'approved', startDate: '2026-08-03', endDate: '2026-08-04',
  approvedBy: 'u-1', approvedAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z', ...extra,
});
const entry = (extra: Record<string, unknown> = {}) => ({ date: '2026-08-03', sectionId: 's1', classPeriodId: 'p1', substituteStaffId: 'cover', ...extra });

function build(row: Record<string, unknown> | undefined, others: Record<string, unknown>[] = []) {
  const rows: Record<string, unknown> = { 'STAFF#absent#LEAVE#l1': row, 'STAFF#cover': staff('cover') };
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key]),
    updateItem: jest.fn(async (..._args: unknown[]) => row),
    queryFilled: jest.fn(async (_c: unknown, _t: string, _p: string, opts: { match: (l: unknown) => boolean }) => (
      { items: others.filter(opts.match) }
    )),
  };
  return { svc: new LeaveService(ddb as never, { publishEvent: jest.fn() } as never), ddb };
}
const write = (ddb: ReturnType<typeof build>['ddb']) => {
  const [, , , update, values, condition] = ddb.updateItem.mock.calls[0] as [unknown, unknown, unknown, string, Record<string, unknown>, string];
  return { update, values, condition };
};
const code = (c: string) => ({ response: { code: c } });

describe('leave sheets (#2696)', () => {
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { acadStaffLeaveSheets: 'on' } }); });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('does nothing while the switch is off', async () => {
    delete process.env.CORE_FLAGS_JSON;
    const { svc, ddb } = build(leave());
    await expect(svc.reopenLeaveRequest('absent', 'l1', {}, ctx)).rejects.toMatchObject(code('LEAVE_SHEETS_DISABLED'));
    await expect(svc.setClassCover('absent', 'l1', { items: [], expectedUpdatedAt: 'x' }, ctx)).rejects.toMatchObject(code('LEAVE_SHEETS_DISABLED'));
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it('reopens an approved request to pending and keeps the undone answer', async () => {
    const { svc, ddb } = build(leave());
    await svc.reopenLeaveRequest('absent', 'l1', { note: 'wrong day' }, ctx);
    const { update, values, condition } = write(ddb);
    expect(update).toContain('list_append');
    expect(update).toContain('REMOVE approvedBy');
    expect(condition).toBe('#status = :was');
    expect(values).toMatchObject({ ':status': 'pending', ':was': 'approved' });
    expect(values[':entry']).toEqual([expect.objectContaining({ from: 'approved', by: 'head', decidedBy: 'u-1', note: 'wrong day' })]);
  });

  it('keeps the reason of a turned-down request in the history', async () => {
    const { svc, ddb } = build(leave({ status: 'rejected', rejectionReason: 'Exam week', updatedBy: 'u-2' }));
    await svc.reopenLeaveRequest('absent', 'l1', {}, ctx);
    expect(write(ddb).values[':entry']).toEqual([expect.objectContaining({ from: 'rejected', decidedBy: 'u-2', rejectionReason: 'Exam week' })]);
  });

  it('does not reopen a turned-down request whose days were asked again', async () => {
    const turnedDown = leave({ status: 'rejected' });
    const { svc, ddb } = build(turnedDown, [turnedDown, leave({ leaveId: 'l2', status: 'pending' })]);
    await expect(svc.reopenLeaveRequest('absent', 'l1', {}, ctx)).rejects.toMatchObject({ response: { code: 'LEAVE_ALREADY_REQUESTED', meta: { leaveId: 'l2' } } });
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it.each(['rejected', 'cancelled'])('reopens when the other request for those days is %s', async (status) => {
    const turnedDown = leave({ status: 'rejected' });
    const { svc, ddb } = build(turnedDown, [turnedDown, leave({ leaveId: 'l2', status })]);
    await svc.reopenLeaveRequest('absent', 'l1', {}, ctx);
    expect(ddb.updateItem).toHaveBeenCalled();
  });

  it.each(['pending', 'cancelled'])('does not reopen a %s request', async (status) => {
    const { svc, ddb } = build(leave({ status }));
    await expect(svc.reopenLeaveRequest('absent', 'l1', {}, ctx)).rejects.toMatchObject(code('LEAVE_STATUS_CONFLICT'));
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it('stores cover per period with the name, on the version read', async () => {
    const { svc, ddb } = build(leave());
    await svc.setClassCover('absent', 'l1', { items: [entry()], expectedUpdatedAt: 'seen' }, ctx);
    const { values, condition } = write(ddb);
    expect(values[':cover']).toEqual([{ ...entry(), substituteName: 'F cover' }]);
    expect(condition).toContain('updatedAt = :seen');
    expect(values[':seen']).toBe('seen');
  });

  it.each([
    ['a day outside the leave', leave(), entry({ date: '2026-08-05' }), 'LEAVE_COVER_DATE_OUTSIDE'],
    ['the absent person', leave(), entry({ substituteStaffId: 'absent' }), 'LEAVE_SUBSTITUTE_INVALID'],
    ['an unknown cover teacher', leave(), entry({ substituteStaffId: 'ghost' }), 'LEAVE_SUBSTITUTE_INVALID'],
    ['a turned-down request', leave({ status: 'rejected' }), entry(), 'LEAVE_STATUS_CONFLICT'],
  ])('refuses %s', async (_label, row, item, expected) => {
    const { svc, ddb } = build(row);
    await expect(svc.setClassCover('absent', 'l1', { items: [item], expectedUpdatedAt: 'seen' }, ctx)).rejects.toMatchObject(code(expected));
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it("does not let an admin reopen their own request", async () => {
    const { svc, ddb } = build(leave());
    ddb.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) => (key === 'STAFF#absent' ? { ...staff('absent'), userId: 'head' } : leave()));
    await expect(svc.reopenLeaveRequest('absent', 'l1', {}, { ...ctx, globalRole: 'TenantAdmin' })).rejects.toMatchObject(code('LEAVE_SELF_DECISION'));
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it('answers a lost race with 409', async () => {
    const { svc, ddb } = build(leave());
    ddb.updateItem.mockRejectedValueOnce(Object.assign(new Error('no'), { name: 'ConditionalCheckFailedException' }));
    await expect(svc.setClassCover('absent', 'l1', { items: [], expectedUpdatedAt: 'stale' }, ctx)).rejects.toMatchObject(code('LEAVE_CHANGED'));
  });
});

describe('leave I am part of (#2696)', () => {
  const classCover = [entry(), entry({ classPeriodId: 'p2', substituteStaffId: 'other' })];

  async function mine(me: string, row: Record<string, unknown>) {
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      queryGSI: jest.fn(async (_c: unknown, index: string) => (
        index === 'GSI2' ? { items: [{ staffId: me, userId: 'head' }] } : { items: [{ ...leave({ classCover, ...row }), staffName: 'A' }] }
      )),
    };
    const svc = new LeaveService(ddb as never, { publishEvent: jest.fn() } as never);
    return (await svc.schoolLeaveInvolvingMe('sch', { from: '2026-08-03', to: '2026-08-04' }, ctx)).items;
  }

  it('gives someone covering single periods their own entries only', async () => {
    const [row] = await mine('cover', {});
    expect(row.classCover).toEqual([classCover[0]]);
  });

  it.each([
    ['the absent person', 'absent', {}],
    ['the substitute for the whole leave', 'whole', { substituteStaffId: 'whole' }],
  ])('gives %s every entry', async (_label, me, row) => {
    const [found] = await mine(me, row);
    expect(found.classCover).toEqual(classCover);
  });

  it('leaves out leave the caller has no part in', async () => {
    await expect(mine('stranger', {})).resolves.toEqual([]);
  });
});
