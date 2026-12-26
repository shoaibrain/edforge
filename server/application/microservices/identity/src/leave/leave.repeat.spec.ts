/** A save whose answer was lost is sent again: no second request, and the same answer succeeds. */
import { LeaveService } from './leave.service';
import type { RequestContext } from '../common/entities/base.entity';

const ctx = { userId: 'head', tenantId: 't', email: 'head@school.test', globalRole: 'TenantAdmin', jwtToken: 'j' } as RequestContext;
const lost = () => Object.assign(new Error('no'), { name: 'ConditionalCheckFailedException' });
const ask = (extra: Record<string, unknown> = {}) => ({
  leaveType: 'sick', startDate: '2026-08-03', endDate: '2026-08-03', durationType: 'full_day', reason: 'Flu', ...extra,
}) as never;

/** A table that keeps what is written, with the two conditions the service uses. */
function build() {
  const rows = new Map<string, Record<string, unknown>>([
    ['STAFF#a', { tenantId: 't', staffId: 'a', firstName: 'F', lastSurname: 'L', primarySchoolId: 'sch' }],
  ]);
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows.get(key)),
    putItem: jest.fn(async (_c: unknown, item: Record<string, unknown>, condition?: string) => {
      if (condition === 'attribute_not_exists(entityKey)' && rows.has(item.entityKey as string)) throw lost();
      rows.set(item.entityKey as string, item);
    }),
    updateItem: jest.fn(async (_c: unknown, _t: string, key: string, _u: string, values: Record<string, unknown>, condition?: string) => {
      const row = rows.get(key)!;
      if (condition === '#status = :pending' && row.status !== values[':pending']) throw lost();
      const next = { ...row, status: values[':status'], ...(values[':rejectionReason'] !== undefined && { rejectionReason: values[':rejectionReason'] }) };
      rows.set(key, next);
      return next;
    }),
  };
  const publishEvent = jest.fn().mockResolvedValue(undefined);
  const svc = new LeaveService(ddb as never, { publishEvent } as never);
  const stored = () => [...rows.keys()].filter((k) => k.includes('#LEAVE#'));
  return { svc, ddb, rows, stored, publishEvent };
}
const code = (c: string) => ({ response: { code: c } });

describe('the same leave sent twice', () => {
  it('returns the first request and writes nothing', async () => {
    const { svc, stored, publishEvent } = build();
    const first = await svc.createLeaveRequest('a', ask(), ctx);
    const again = await svc.createLeaveRequest('a', ask(), ctx);
    expect(again.leaveId).toBe(first.leaveId);
    expect(stored()).toHaveLength(1);
    expect(publishEvent).toHaveBeenCalledTimes(1);
  });

  it('stays one request when both arrive at once', async () => {
    const { svc, stored, publishEvent } = build();
    const [one, two] = await Promise.all([svc.createLeaveRequest('a', ask(), ctx), svc.createLeaveRequest('a', ask(), ctx)]);
    expect(one.leaveId).toBe(two.leaveId);
    expect(stored()).toHaveLength(1);
    expect(publishEvent).toHaveBeenCalledTimes(1);
  });

  it('refuses the same days with a different reason, naming the request', async () => {
    const { svc } = build();
    const first = await svc.createLeaveRequest('a', ask(), ctx);
    await expect(svc.createLeaveRequest('a', ask({ reason: 'Other' }), ctx)).rejects.toMatchObject({
      response: { code: 'LEAVE_ALREADY_REQUESTED', meta: { leaveId: first.leaveId, status: 'pending' } },
    });
  });

  it.each([
    { documentUrl: 'https://files.test/note.pdf' },
    { documentFileName: 'note.pdf' },
    { emergencyContact: { name: 'Kin', phone: '100' } },
    { substituteStaffId: 'b' },
    { notes: 'More' },
  ])('does not drop %o sent the second time', async (added) => {
    const { svc } = build();
    await svc.createLeaveRequest('a', ask(), ctx);
    await expect(svc.createLeaveRequest('a', ask(added), ctx)).rejects.toMatchObject(code('LEAVE_ALREADY_REQUESTED'));
  });

  it('takes the same emergency contact as the same request', async () => {
    const { svc } = build();
    const contact = { emergencyContact: { name: 'Kin', phone: '100' } };
    const first = await svc.createLeaveRequest('a', ask(contact), ctx);
    await expect(svc.createLeaveRequest('a', ask(contact), ctx)).resolves.toMatchObject({ leaveId: first.leaveId });
  });

  it.each([{ leaveType: 'personal' }, { durationType: 'half_day_am' }, { endDate: '2026-08-04' }])('takes %o as another request', async (change) => {
    const { svc, stored } = build();
    await svc.createLeaveRequest('a', ask(), ctx);
    await svc.createLeaveRequest('a', ask(change), ctx);
    expect(stored()).toHaveLength(2);
  });

  it('takes the days again once the request was turned down', async () => {
    const { svc, stored } = build();
    const first = await svc.createLeaveRequest('a', ask(), ctx);
    await svc.rejectLeaveRequest('a', first.leaveId, { rejectionReason: 'Exams' }, ctx);
    const second = await svc.createLeaveRequest('a', ask(), ctx);
    expect(second.status).toBe('pending');
    expect(stored()).toHaveLength(2);
    await expect(svc.createLeaveRequest('a', ask(), ctx)).resolves.toMatchObject({ leaveId: second.leaveId });
  });
});

describe('the same answer sent twice', () => {
  async function pending() {
    const built = build();
    const { leaveId } = await built.svc.createLeaveRequest('a', ask(), ctx);
    return { ...built, leaveId };
  }

  it('approving again succeeds without a second write or event', async () => {
    const { svc, ddb, leaveId, publishEvent } = await pending();
    await svc.approveLeaveRequest('a', leaveId, {}, ctx);
    await expect(svc.approveLeaveRequest('a', leaveId, {}, ctx)).resolves.toMatchObject({ status: 'approved' });
    expect(ddb.updateItem).toHaveBeenCalledTimes(1);
    expect(publishEvent).toHaveBeenCalledTimes(2);
  });

  it('rejecting again with the same reason succeeds', async () => {
    const { svc, leaveId } = await pending();
    await svc.rejectLeaveRequest('a', leaveId, { rejectionReason: 'Exams' }, ctx);
    await expect(svc.rejectLeaveRequest('a', leaveId, { rejectionReason: 'Exams' }, ctx)).resolves.toMatchObject({ status: 'rejected' });
  });

  it('refuses a second rejection with another reason', async () => {
    const { svc, leaveId } = await pending();
    await svc.rejectLeaveRequest('a', leaveId, { rejectionReason: 'Exams' }, ctx);
    await expect(svc.rejectLeaveRequest('a', leaveId, { rejectionReason: 'Other' }, ctx)).rejects.toThrow('Only pending');
  });

  it('refuses a different answer', async () => {
    const { svc, leaveId } = await pending();
    await svc.approveLeaveRequest('a', leaveId, {}, ctx);
    await expect(svc.rejectLeaveRequest('a', leaveId, { rejectionReason: 'No' }, ctx)).rejects.toThrow('Only pending');
    await expect(svc.approveLeaveRequest('a', leaveId, { substituteStaffId: 'other' }, ctx)).rejects.toThrow('Only pending');
  });

  it('does not overturn an answer that landed between the read and the write', async () => {
    const { svc, ddb, rows, leaveId } = await pending();
    const key = `STAFF#a#LEAVE#${leaveId}`;
    const write = ddb.updateItem.getMockImplementation()!;
    ddb.updateItem.mockImplementationOnce(async (...args) => {
      rows.set(key, { ...rows.get(key), status: 'rejected', rejectionReason: 'Exams' });
      return write(...args);
    });
    await expect(svc.approveLeaveRequest('a', leaveId, {}, ctx)).rejects.toThrow('Only pending');
    expect(rows.get(key)).toMatchObject({ status: 'rejected' });
  });
});
