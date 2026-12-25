/**
 * Unit spec for LeaveService — Sprint C0.b.1.
 *
 * Locks the cancel path against the regression that caused the 2026-05-14
 * S3.2 smoke 500: a malformed body with `reason` (instead of
 * `cancellationReason`) made it past the un-validated controller and
 * passed `undefined` into the DDB UpdateItem expression, which rejected
 * the value with a 500. The controller now Zod-validates the body so
 * that path can't repeat; this spec covers the post-validation behavior
 * of the service itself:
 *
 *   - 404 when the leave row doesn't exist
 *   - 400 when status is not in ['pending', 'approved']
 *   - 2xx + DDB UpdateItem with a defined cancellationReason
 *   - LeaveCancelled event published with cancelledBy + reason
 */

import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { LeaveService } from './leave.service';
import type { Leave } from '../common/entities/leave.entity';
import type { RequestContext } from '../common/entities/base.entity';

function makeLeave(overrides: Partial<Leave> = {}): Leave {
  return {
    tenantId: 't',
    entityKey: 'STAFF#s#LEAVE#l',
    entityType: 'LEAVE',
    leaveId: 'l',
    staffId: 's',
    staffName: 'A B',
    schoolId: 'sch',
    schoolName: 'Sch',
    leaveType: 'casual',
    startDate: '2026-08-01',
    endDate: '2026-08-01',
    durationType: 'full_day',
    totalDays: 1,
    totalHours: 8,
    reason: 'rest',
    status: 'pending',
    version: 1,
    createdAt: '2026-07-30T00:00:00Z',
    updatedAt: '2026-07-30T00:00:00Z',
    createdBy: 'u',
    updatedBy: 'u',
    ...overrides,
  } as unknown as Leave;
}

const ctx: RequestContext = {
  userId: 'admin-1',
  tenantId: 't',
  email: 'a@b.c',
  globalRole: 'TenantAdmin',
  jwtToken: 'jwt',
  username: 'a@b.c',
} as RequestContext;

function buildService(opts: {
  getItem: jest.Mock;
  updateItem: jest.Mock;
  publishEvent?: jest.Mock;
}): { svc: LeaveService; publishEvent: jest.Mock } {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: opts.getItem,
    updateItem: opts.updateItem,
  } as any;
  const publishEvent = opts.publishEvent ?? jest.fn().mockResolvedValue(undefined);
  const eventsService = { publishEvent } as any;
  const svc = new LeaveService(ddb, eventsService);
  return { svc, publishEvent };
}

describe('LeaveService.cancelLeaveRequest — C0.b.1', () => {
  it('throws NotFoundException when the leave row is missing', async () => {
    const { svc } = buildService({
      getItem: jest.fn().mockResolvedValue(null),
      updateItem: jest.fn(),
    });
    await expect(
      svc.cancelLeaveRequest('s', 'l', 'cleanup', ctx),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('throws BadRequestException when status is not pending or approved', async () => {
    const { svc } = buildService({
      getItem: jest.fn().mockResolvedValue(makeLeave({ status: 'rejected' })),
      updateItem: jest.fn(),
    });
    await expect(
      svc.cancelLeaveRequest('s', 'l', 'cleanup', ctx),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('updates status to cancelled, returns 2xx-shaped response, emits LeaveCancelled event', async () => {
    const existing = makeLeave({ status: 'approved' });
    const cancelled = makeLeave({
      status: 'cancelled',
      cancellationReason: 'cleanup',
      cancelledAt: 'now',
      version: 2,
    } as Partial<Leave>);
    const getItem = jest.fn().mockResolvedValue(existing);
    const updateItem = jest.fn().mockResolvedValue(cancelled);
    const { svc, publishEvent } = buildService({ getItem, updateItem });

    const r = await svc.cancelLeaveRequest('s', 'l', 'cleanup', ctx);

    // Service composed the SET expression with a *defined* cancellationReason.
    // This is the line that previously received `undefined` and 500'd.
    expect(updateItem).toHaveBeenCalledTimes(1);
    const updateCallArgs = updateItem.mock.calls[0];
    const values = updateCallArgs[4];
    expect(values[':cancellationReason']).toBe('cleanup');
    expect(values[':status']).toBe('cancelled');

    // LeaveCancelled event was published (Approve/Reject parity).
    expect(publishEvent).toHaveBeenCalledTimes(1);
    const evt = publishEvent.mock.calls[0][0];
    expect(evt.eventType).toBe('LeaveCancelled');
    expect(evt.leaveId).toBe('l');
    expect(evt.staffId).toBe('s');
    expect(evt.cancelledBy).toBe(ctx.userId);
    expect(evt.cancellationReason).toBe('cleanup');

    expect(r.leaveId).toBe('l');
  });
});

describe('LeaveService.cancelLeaveRequest — a staff member withdrawing their own leave (#2374)', () => {
  const conditionFailed = () => Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });

  it('holds the write to the leave still being pending', async () => {
    const updateItem = jest.fn().mockResolvedValue(makeLeave({ status: 'cancelled' } as Partial<Leave>));
    const { svc } = buildService({ getItem: jest.fn().mockResolvedValue(makeLeave({ status: 'pending' })), updateItem });
    await svc.cancelLeaveRequest('s', 'l', 'plans changed', ctx, { onlyPending: true });
    const [, , , , values, condition, names] = updateItem.mock.calls[0];
    expect(condition).toBe('#status = :pending');
    expect(values[':pending']).toBe('pending');
    expect(names['#status']).toBe('status');
  });

  it('refuses with LEAVE_SELF_DECIDED when the leave is approved between the guard and the update', async () => {
    const stored = makeLeave({ status: 'pending' });
    const getItem = jest.fn().mockImplementation(async () => ({ ...stored }));
    // The principal approves after the service read it as pending; DynamoDB then refuses the conditional write.
    const updateItem = jest.fn().mockImplementation(async (_c, _t, _k, _e, values: Record<string, unknown>, condition?: string) => {
      stored.status = 'approved' as Leave['status'];
      if (condition === '#status = :pending' && stored.status !== values[':pending']) throw conditionFailed();
      return { ...stored, status: 'cancelled' };
    });
    const { svc, publishEvent } = buildService({ getItem, updateItem });

    const err = await svc.cancelLeaveRequest('s', 'l', 'plans changed', ctx, { onlyPending: true }).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.getResponse()).toMatchObject({ code: 'LEAVE_SELF_DECIDED' });
    expect(stored.status).toBe('approved');
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it('refuses an already approved leave before writing', async () => {
    const updateItem = jest.fn();
    const { svc } = buildService({ getItem: jest.fn().mockResolvedValue(makeLeave({ status: 'approved' })), updateItem });
    const err = await svc.cancelLeaveRequest('s', 'l', 'plans changed', ctx, { onlyPending: true }).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'LEAVE_SELF_DECIDED' });
    expect(updateItem).not.toHaveBeenCalled();
  });

  it('leaves the principal and tenant admin path unconditional, so they still cancel approved leave', async () => {
    const updateItem = jest.fn().mockResolvedValue(makeLeave({ status: 'cancelled' } as Partial<Leave>));
    const { svc } = buildService({ getItem: jest.fn().mockResolvedValue(makeLeave({ status: 'approved' })), updateItem });
    await svc.cancelLeaveRequest('s', 'l', 'cleanup', ctx);
    expect(updateItem.mock.calls[0][5]).toBeUndefined();
    expect(updateItem.mock.calls[0][4][':pending']).toBeUndefined();
  });

  it('passes other write errors through', async () => {
    const boom = Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
    const { svc } = buildService({ getItem: jest.fn().mockResolvedValue(makeLeave()), updateItem: jest.fn().mockRejectedValue(boom) });
    await expect(svc.cancelLeaveRequest('s', 'l', 'x', ctx, { onlyPending: true })).rejects.toBe(boom);
  });
});

describe('LeaveService.listSchoolLeave', () => {
  const page = (items: Partial<Leave>[], next?: Record<string, string>) => ({
    items: items.map((i) => makeLeave(i)),
    lastEvaluatedKey: next ? Buffer.from(JSON.stringify(next)).toString('base64') : undefined,
    hasMore: !!next,
  });

  function build(queryGSI: jest.Mock): LeaveService {
    const ddb = { getClient: jest.fn().mockResolvedValue({}), queryGSI } as any;
    return new LeaveService(ddb, { publishEvent: jest.fn() } as any);
  }

  it('queries the school partition with an overlap filter and sorts by start date', async () => {
    const queryGSI = jest.fn().mockResolvedValue(
      page([
        { leaveId: 'b', staffName: 'Bikash', startDate: '2026-12-09', endDate: '2026-12-10' },
        { leaveId: 'a', staffName: 'Anita', startDate: '2026-11-20', endDate: '2027-02-17' },
      ]),
    );
    const r = await build(queryGSI).listSchoolLeave('sch', { from: '2026-11-16', to: '2026-12-15' }, ctx);

    const [, index, pk, sk, op, filter, values, names, , , options] = queryGSI.mock.calls[0];
    expect([index, pk, sk, op]).toEqual(['GSI1', 'SCHOOL#sch', 'LEAVE#2026-12-15~', 'lte']);
    expect(options).toEqual({ scanIndexForward: false });
    expect(filter).toBe('entityType = :entityType AND startDate <= :to AND endDate >= :from');
    expect(values).toEqual({ ':entityType': 'LEAVE', ':from': '2026-11-16', ':to': '2026-12-15' });
    expect(names).toBeUndefined();
    expect(r.items.map((l) => l.leaveId)).toEqual(['a', 'b']);
    expect(r.truncated).toBe(false);
  });

  it('adds the status filter and follows the cursor across pages', async () => {
    const queryGSI = jest
      .fn()
      .mockResolvedValueOnce(page([{ leaveId: 'a' }], { gsi1pk: 'SCHOOL#sch', gsi1sk: 'LEAVE#x' }))
      .mockResolvedValueOnce(page([{ leaveId: 'b' }]));
    const r = await build(queryGSI).listSchoolLeave('sch', { from: '2026-11-16', to: '2026-12-15', status: 'pending' }, ctx);

    expect(queryGSI).toHaveBeenCalledTimes(2);
    expect(queryGSI.mock.calls[0][5]).toContain('#status = :status');
    expect(queryGSI.mock.calls[0][7]).toEqual({ '#status': 'status' });
    expect(queryGSI.mock.calls[1][9]).toEqual({ gsi1pk: 'SCHOOL#sch', gsi1sk: 'LEAVE#x' });
    expect(r.items).toHaveLength(2);
  });

  it('reads newest first, so the current range survives more than ten pages of older rows', async () => {
    const queryGSI = jest
      .fn()
      .mockResolvedValueOnce(page([
        { leaveId: 'late', staffName: 'Bikash', startDate: '2026-12-09', endDate: '2026-12-10' },
        { leaveId: 'early', staffName: 'Anita', startDate: '2026-11-16', endDate: '2026-11-18' },
      ], { k: 'p1' }))
      .mockResolvedValue(page([], { k: 'older' }));
    const r = await build(queryGSI).listSchoolLeave('sch', { from: '2026-11-16', to: '2026-12-15' }, ctx);

    expect(queryGSI).toHaveBeenCalledTimes(10);
    expect(r.truncated).toBe(true);
    expect(r.items.map((l) => l.leaveId)).toEqual(['early', 'late']);
  });

  it('drops rows of another tenant and reports a truncated read at the page cap', async () => {
    const queryGSI = jest.fn().mockResolvedValue(page([{ leaveId: 'x', tenantId: 'other' } as Partial<Leave>], { k: 'v' }));
    const r = await build(queryGSI).listSchoolLeave('sch', { from: '2026-11-16', to: '2026-12-15' }, ctx);

    expect(queryGSI).toHaveBeenCalledTimes(10);
    expect(r.items).toEqual([]);
    expect(r.truncated).toBe(true);
  });
});

describe('LeaveService.schoolLeaveCounts (R4B-9)', () => {
  it('counts distinct approved staff per day inside the range, with no names', async () => {
    const queryGSI = jest.fn().mockResolvedValue({
      items: [
        makeLeave({ leaveId: 'a', staffId: 's1', staffName: 'Anita', startDate: '2026-11-14', endDate: '2026-11-17', status: 'approved' }),
        makeLeave({ leaveId: 'b', staffId: 's2', staffName: 'Bikash', startDate: '2026-11-17', endDate: '2026-11-17', status: 'approved' }),
      ],
      hasMore: false,
    });
    const svc = new LeaveService({ getClient: jest.fn().mockResolvedValue({}), queryGSI } as any, { publishEvent: jest.fn() } as any);
    const r = await svc.schoolLeaveCounts('sch', { from: '2026-11-16', to: '2026-12-15' }, ctx);
    expect(queryGSI.mock.calls[0][6]).toEqual(expect.objectContaining({ ':status': 'approved' }));
    expect(r).toEqual({ items: [{ date: '2026-11-16', count: 1 }, { date: '2026-11-17', count: 2 }], truncated: false });
    expect(JSON.stringify(r)).not.toMatch(/Anita|Bikash|s1|s2/);
  });
});

describe('LeaveService.createLeaveRequest — a staff member asking for their own leave (#2374)', () => {
  it('lands as pending with no decision, whatever else the body carries', async () => {
    const { CreateLeaveRequestDtoZ } = await import('./leave.controller');
    const body = (CreateLeaveRequestDtoZ as any).schema.parse({
      leaveType: 'sick',
      startDate: '2026-08-03',
      endDate: '2026-08-03',
      status: 'approved',
      approvedBy: 'teacher-1',
      approvedAt: '2026-08-01T00:00:00Z',
      staffId: 'someone-else',
    });
    expect(body).not.toHaveProperty('status');
    expect(body).not.toHaveProperty('approvedBy');
    expect(body).not.toHaveProperty('staffId');

    const putItem = jest.fn().mockResolvedValue(undefined);
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.includes('#LEAVE#') ? undefined : { staffId: 's', firstName: 'A', lastSurname: 'B', primarySchoolId: 'sch' })),
      putItem,
    } as any;
    const svc = new LeaveService(ddb, { publishEvent: jest.fn().mockResolvedValue(undefined) } as any);
    const res = await svc.createLeaveRequest('s', { ...body, status: 'approved', approvedBy: 'teacher-1' } as any, { ...ctx, userId: 'teacher-1', globalRole: 'TenantUser' } as RequestContext);

    expect(res).toMatchObject({ staffId: 's', status: 'pending', schoolId: 'sch' });
    expect(res.approvedBy).toBeUndefined();
    expect(putItem.mock.calls[0][1]).toMatchObject({ staffId: 's', status: 'pending', createdBy: 'teacher-1' });
    expect(putItem.mock.calls[0][1].approvedBy).toBeUndefined();
  });
});
