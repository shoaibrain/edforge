/**
 * R4B-11 — Leave.substituteStaffId: validated (another active staff member at
 * the leave's school) on create and approve, stored with the name, returned;
 * and the caller's own leave and cover for the timetable (involving=me).
 */
import { BadRequestException } from '@nestjs/common';
import { LeaveService } from './leave.service';
import type { RequestContext } from '../common/entities/base.entity';

const ctx = { userId: 'user-me', tenantId: 't', email: 'me@school.test', globalRole: 'TenantAdmin', jwtToken: 'j' } as RequestContext;

const staff = (staffId: string, extra: Record<string, unknown> = {}) => ({
  tenantId: 't', entityKey: `STAFF#${staffId}`, entityType: 'STAFF', staffId, firstName: 'F', lastSurname: staffId,
  primarySchoolId: 'sch', schoolAssignments: [], status: 'active', employmentStatus: 'active', ...extra,
});

function build(rows: Record<string, unknown>) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key]),
    putItem: jest.fn().mockResolvedValue(undefined),
    updateItem: jest.fn(async (..._args: unknown[]) => ({ ...(rows['STAFF#absent#LEAVE#l1'] as object), status: 'approved' })),
    queryGSI: jest.fn(),
  };
  return { svc: new LeaveService(ddb as never, { publishEvent: jest.fn().mockResolvedValue(undefined) } as never), ddb };
}

const createDto = (substituteStaffId?: string) => ({
  leaveType: 'sick', startDate: '2026-08-03', endDate: '2026-08-03', durationType: 'full_day', ...(substituteStaffId && { substituteStaffId }),
}) as never;

describe('LeaveService substitute validation', () => {
  it('stores and returns a valid substitute with their name', async () => {
    const { svc, ddb } = build({ 'STAFF#absent': staff('absent'), 'STAFF#cover': staff('cover') });
    const r = await svc.createLeaveRequest('absent', createDto('cover'), ctx);
    expect(r).toMatchObject({ substituteStaffId: 'cover', substituteStaffName: 'F cover' });
    expect(ddb.putItem.mock.calls[0][1]).toMatchObject({ substituteStaffId: 'cover', substituteStaffName: 'F cover' });
  });

  it('accepts a substitute assigned to the school (not their primary school) without an end date', async () => {
    const { svc } = build({
      'STAFF#absent': staff('absent'),
      'STAFF#cover': staff('cover', { primarySchoolId: 'other', schoolAssignments: [{ schoolId: 'sch', beginDate: '2026-01-01' }] }),
    });
    await expect(svc.createLeaveRequest('absent', createDto('cover'), ctx)).resolves.toMatchObject({ substituteStaffId: 'cover' });
  });

  it.each([
    ['themself', 'absent', {}],
    ['unknown', 'ghost', {}],
    ['inactive', 'cover', { status: 'inactive' }],
    ['on leave', 'cover', { employmentStatus: 'on_leave' }],
    ['terminated', 'cover', { employmentStatus: 'terminated' }],
    ['at another school', 'cover', { primarySchoolId: 'other' }],
    ['whose assignment here ended', 'cover', { primarySchoolId: 'other', schoolAssignments: [{ schoolId: 'sch', endDate: '2026-06-30' }] }],
  ])('refuses a substitute who is %s', async (_label, subId, extra) => {
    const { svc, ddb } = build({ 'STAFF#absent': staff('absent'), 'STAFF#cover': staff('cover', extra) });
    const err = await svc.createLeaveRequest('absent', createDto(subId), ctx).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: 'LEAVE_SUBSTITUTE_INVALID' });
    expect(ddb.putItem).not.toHaveBeenCalled();
  });

  it.each([
    ['their own', 'user-me', true],
    ["someone else's", 'user-other', false],
  ])('an admin approving %s leave records whether a second person saw it', async (_label, userId, marked) => {
    const leave = { tenantId: 't', leaveId: 'l1', staffId: 'absent', schoolId: 'sch', status: 'pending', startDate: '2026-08-03', endDate: '2026-08-03' };
    const { svc, ddb } = build({ 'STAFF#absent#LEAVE#l1': leave, 'STAFF#absent': staff('absent', { userId }) });
    await svc.approveLeaveRequest('absent', 'l1', {}, ctx);
    const [, , , expr, values] = ddb.updateItem.mock.calls[0] as [unknown, unknown, unknown, string, Record<string, unknown>];
    expect(expr.includes('noSecondPerson = :noSecondPerson')).toBe(marked);
    expect(values[':noSecondPerson']).toBe(marked ? true : undefined);
  });

  it('approve can name the cover, validated the same way', async () => {
    const leave = { tenantId: 't', leaveId: 'l1', staffId: 'absent', schoolId: 'sch', status: 'pending', startDate: '2026-08-03', endDate: '2026-08-03' };
    const { svc, ddb } = build({ 'STAFF#absent#LEAVE#l1': leave, 'STAFF#cover': staff('cover') });
    await svc.approveLeaveRequest('absent', 'l1', { substituteStaffId: 'cover' }, ctx);
    const [, , , expr, values] = ddb.updateItem.mock.calls[0] as [unknown, unknown, unknown, string, Record<string, unknown>];
    expect(expr).toContain('substituteStaffId = :substituteStaffId');
    expect(values).toMatchObject({ ':substituteStaffId': 'cover', ':substituteStaffName': 'F cover' });

    const bad = build({ 'STAFF#absent#LEAVE#l1': leave, 'STAFF#cover': staff('cover', { primarySchoolId: 'x' }) });
    await expect(bad.svc.approveLeaveRequest('absent', 'l1', { substituteStaffId: 'cover' }, ctx)).rejects.toBeInstanceOf(BadRequestException);
    expect(bad.ddb.updateItem).not.toHaveBeenCalled();
  });
});

describe('LeaveService.schoolLeaveInvolvingMe', () => {
  const leave = (leaveId: string, staffId: string, substituteStaffId?: string) => ({
    tenantId: 't', entityType: 'LEAVE', leaveId, staffId, staffName: staffId, schoolId: 'sch', leaveType: 'sick',
    startDate: '2026-08-03', endDate: '2026-08-04', durationType: 'half_day_am', totalDays: 0.5, status: 'approved',
    reason: 'private', emergencyContact: { name: 'x', phone: '1' }, ...(substituteStaffId && { substituteStaffId, substituteStaffName: 'F me' }),
  });

  it("returns only leave the caller is away on or covers, as the cover projection", async () => {
    const { svc, ddb } = build({});
    ddb.queryGSI.mockImplementation(async (_c: unknown, index: string) => index === 'GSI2'
      ? { items: [staff('me', { userId: 'user-me' })], hasMore: false }
      : { items: [leave('l1', 'absent', 'me'), leave('l2', 'me'), leave('l3', 'someone', 'else')], hasMore: false });
    const r = await svc.schoolLeaveInvolvingMe('sch', { from: '2026-08-01', to: '2026-08-31', status: 'approved' }, ctx);
    expect(r.items.map((i) => i.leaveId)).toEqual(['l1', 'l2']);
    expect(r.items[0]).toEqual({
      leaveId: 'l1', schoolId: 'sch', staffId: 'absent', staffName: 'absent', substituteStaffId: 'me', substituteStaffName: 'F me',
      startDate: '2026-08-03', endDate: '2026-08-04', durationType: 'half_day_am', hours: null, status: 'approved', coverageNotes: null,
    });
    expect(ddb.queryGSI.mock.calls[0][5]).toContain('tenantId = :tenantId');
  });

  it('no staff row for the caller means no rows', async () => {
    const { svc, ddb } = build({});
    ddb.queryGSI.mockResolvedValue({ items: [], hasMore: false });
    await expect(svc.schoolLeaveInvolvingMe('sch', { from: '2026-08-01', to: '2026-08-31' }, ctx)).resolves.toEqual({ items: [], truncated: false });
    expect(ddb.queryGSI).toHaveBeenCalledTimes(1);
  });
});
