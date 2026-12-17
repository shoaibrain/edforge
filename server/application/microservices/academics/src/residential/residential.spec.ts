/**
 * #1947 — residential life: schemas, route permissions, the gate, residences
 * and rooms, and residencies (start, move, end) against an in-memory table
 * that honours the conditions the service writes.
 */
import 'reflect-metadata';
import { createResidentialLeaveSchema, listResidentialLeavesQuerySchema, saveResidenceRoomSchema, startResidencySchema, updateResidenceSchema } from '@aibrains/shared-types';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { ResidentialController } from './residential.controller';
import { ResidentialKeys } from './residential.service';
import { OTHER_SCHOOL, ROOM_A, ROOM_B, S1, S2, S3, SCHOOL, build, code, ctx, flags, setUp } from './residential.test-kit';

afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

describe('schemas and routes', () => {
  it('room beds are unique and the update needs a change', () => {
    expect(saveResidenceRoomSchema.safeParse({ name: '101', beds: ['A', 'a'] }).success).toBe(false);
    expect(saveResidenceRoomSchema.parse({ name: '101', beds: ['A'] }).status).toBe('available');
    expect(updateResidenceSchema.safeParse({}).success).toBe(false);
    expect(startResidencySchema.safeParse({ studentId: S1, residenceId: ROOM_A, roomId: ROOM_A, bed: 'A', startDate: '17-12-2026' }).success).toBe(false);
  });

  it('reads ask for students:view and writes for students:edit', () => {
    const perm = (h: keyof ResidentialController) => Reflect.getMetadata(PERMISSION_KEY, ResidentialController.prototype[h]);
    for (const h of ['listResidences', 'occupancy', 'listResidencies'] as const) expect(perm(h)).toEqual({ resource: 'students', action: 'view' });
    for (const h of ['listResidences', 'occupancy', 'listResidencies', 'listLeaves'] as const) expect(perm(h)).toEqual({ resource: 'students', action: 'view' });
    for (const h of ['createResidence', 'updateResidence', 'saveRoom', 'start', 'move', 'end', 'requestLeave', 'decideLeave', 'leaveOut', 'leaveReturn', 'cancelLeave'] as const) expect(perm(h)).toEqual({ resource: 'students', action: 'edit' });
  });
});

describe('ResidentialService', () => {
  it('is refused while the flag is off, outside the school administration, and without whole-school access', async () => {
    expect(await code(build().svc.listResidences(SCHOOL, ctx))).toBe('RESIDENTIAL_DISABLED');
    flags({ acadResidential: 'enforce' });
    expect(await code(build({ role: 'Teacher' }).svc.listResidences(SCHOOL, ctx))).toBe('RESIDENTIAL_FORBIDDEN');
    expect(await code(build({ scopeType: 'section' }).svc.listResidences(SCHOOL, ctx))).toBe('SCHOOL_SCOPE_REQUIRED');
    expect(await code(build().svc.listResidences(SCHOOL, ctx))).toBe('ok');
  });

  it('starts a stay, holds the bed and the student, and shows occupancy', async () => {
    flags({ acadResidential: 'enforce' });
    const { svc, events } = build();
    const residenceId = await setUp(svc);
    const stay = await svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_A, bed: 'a', startDate: '2026-12-17' }, ctx);
    expect(stay).toMatchObject({ studentId: S1, bed: 'A', status: 'active', startDate: '2026-12-17' });
    expect(events.map((e) => e.action)).toEqual(['RESIDENCE_CREATED', 'RESIDENCE_ROOM_SAVED', 'RESIDENCE_ROOM_SAVED', 'RESIDENCY_STARTED']);

    expect(await code(svc.start(SCHOOL, { studentId: S2, residenceId, roomId: ROOM_A, bed: 'A', startDate: '2026-12-17' }, ctx))).toBe('BED_TAKEN');
    expect(await code(svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_B, bed: 'A', startDate: '2026-12-17' }, ctx))).toBe('STUDENT_ALREADY_RESIDENT');

    const occ = await svc.occupancy(SCHOOL, residenceId, ctx);
    expect(occ.residence).toMatchObject({ rooms: 2, beds: 3, occupied: 1 });
    expect(occ.rooms[0].beds).toEqual([{ bed: 'A', residencyId: stay.residencyId, studentId: S1, studentName: 'Kid 1' }, { bed: 'B' }]);
    expect((await svc.listResidences(SCHOOL, ctx))[0]).toMatchObject({ name: 'Girls Hostel', occupied: 1 });
  });

  it('checks the student, the residence rule, the room and the bed', async () => {
    flags({ acadResidential: 'enforce' });
    const { svc, student } = build();
    const residenceId = await setUp(svc, ['female']);
    const start = (over: Record<string, unknown>) => svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_A, bed: 'A', startDate: '2026-12-17', ...over } as any, ctx);
    expect(await code(start({ studentId: S3 }))).toBe('STUDENT_NOT_FOUND');
    student('cccccccc-0000-4000-8000-000000000009', 'female', SCHOOL, { mergedIntoStudentId: S1 });
    expect(await code(start({ studentId: 'cccccccc-0000-4000-8000-000000000009' }))).toBe('STUDENT_NOT_FOUND');
    expect(await code(start({ studentId: S2 }))).toBe('RESIDENCE_RESTRICTED');
    expect(await code(start({ roomId: 'eeeeeeee-0000-4000-8000-0000000000ff' }))).toBe('ROOM_NOT_FOUND');
    expect(await code(start({ bed: 'Z' }))).toBe('BED_NOT_FOUND');
    await svc.saveRoom(SCHOOL, residenceId, ROOM_B, saveResidenceRoomSchema.parse({ name: '102', beds: ['A'], status: 'maintenance' }), ctx);
    expect(await code(start({ roomId: ROOM_B }))).toBe('ROOM_UNAVAILABLE');
    expect(await code(start({ residenceId: 'dddddddd-0000-4000-8000-000000000001' }))).toBe('RESIDENCE_NOT_FOUND');
  });

  it('moves a stay in one step and ends it, freeing the beds and the student', async () => {
    flags({ acadResidential: 'enforce' });
    const { svc, ddb } = build();
    const residenceId = await setUp(svc);
    const first = await svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_A, bed: 'A', startDate: '2026-12-10' }, ctx);
    expect(await code(svc.move(SCHOOL, first.residencyId, { residenceId, roomId: ROOM_A, bed: 'A', date: '2026-12-12' }, ctx))).toBe('SAME_BED');
    expect(await code(svc.move(SCHOOL, first.residencyId, { residenceId, roomId: ROOM_B, bed: 'A', date: '2026-12-01' }, ctx))).toBe('MOVE_BEFORE_START');

    const second = await svc.move(SCHOOL, first.residencyId, { residenceId, roomId: ROOM_B, bed: 'A', date: '2026-12-12', reason: 'Asked to share with sister' }, ctx);
    expect(second).toMatchObject({ roomId: ROOM_B, startDate: '2026-12-12', movedFromResidencyId: first.residencyId });
    const all = await svc.listResidencies(SCHOOL, { status: 'all' }, ctx);
    expect(all.find((r) => r.residencyId === first.residencyId)).toMatchObject({ status: 'ended', endDate: '2026-12-12', endReason: 'moved', movedToResidencyId: second.residencyId });
    expect(ddb.rows.has(ResidentialKeys.bedHold(SCHOOL, residenceId, ROOM_A, 'A'))).toBe(false);
    expect(ddb.rows.get(ResidentialKeys.studentStay(S1)).residencyId).toBe(second.residencyId);
    expect(await code(svc.move(SCHOOL, first.residencyId, { residenceId, roomId: ROOM_A, bed: 'B', date: '2026-12-13' }, ctx))).toBe('RESIDENCY_ENDED');

    expect(await code(svc.saveRoom(SCHOOL, residenceId, ROOM_B, saveResidenceRoomSchema.parse({ name: '102', beds: ['C'] }), ctx))).toBe('BED_OCCUPIED');
    expect(await code(svc.updateResidence(SCHOOL, residenceId, { isActive: false }, ctx))).toBe('RESIDENCE_OCCUPIED');
    expect(await code(svc.end(SCHOOL, second.residencyId, { endDate: '2026-12-11' }, ctx))).toBe('END_BEFORE_START');

    expect(ddb.rows.get(`STUDENT#${S1}`)).toMatchObject({ residency: 'boarder', version: 1 });
    const ended = await svc.end(SCHOOL, second.residencyId, { endDate: '2026-12-20', reason: 'left school' }, ctx);
    expect(ddb.rows.get(`STUDENT#${S1}`)).toMatchObject({ residency: 'day_scholar', version: 2 });
    expect(ended).toMatchObject({ status: 'ended', endDate: '2026-12-20', endReason: 'left school' });
    expect(ddb.rows.has(ResidentialKeys.studentStay(S1))).toBe(false);
    expect(await svc.listResidencies(SCHOOL, { status: 'active' }, ctx)).toEqual([]);
    expect(await code(svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_A, bed: 'A', startDate: '2027-01-05' }, ctx))).toBe('ok');
    expect(await code(svc.updateResidence(SCHOOL, residenceId, { name: 'Hostel A' }, ctx))).toBe('ok');
  });

  it('a stale write is refused rather than overwriting a newer room', async () => {
    flags({ acadResidential: 'enforce' });
    const { svc, ddb } = build();
    const residenceId = await setUp(svc);
    const key = ResidentialKeys.room(SCHOOL, residenceId, ROOM_A);
    const realGet = ddb.getItem.getMockImplementation();
    ddb.getItem.mockImplementation(async (c: unknown, t: string, k: string) => (k === key ? { ...(await realGet(c, t, k)), updatedAt: 'old' } : realGet(c, t, k)));
    expect(await code(svc.saveRoom(SCHOOL, residenceId, ROOM_A, saveResidenceRoomSchema.parse({ name: '101', beds: ['A', 'B', 'C'] }), ctx))).toBe('RESIDENTIAL_CHANGED');
  });

  it('a bed taken after the room was read cannot be removed', async () => {
    flags({ acadResidential: 'enforce' });
    const { svc, ddb } = build();
    const residenceId = await setUp(svc);
    const realQuery = ddb.query.getMockImplementation();
    await svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_A, bed: 'B', startDate: '2026-12-17' }, ctx);
    ddb.query.mockImplementation(async (c: unknown, t: string, prefix: string, ...rest: unknown[]) =>
      (prefix.startsWith('RES_BED_HOLD#') ? { items: [], hasMore: false } : realQuery(c, t, prefix, ...rest)));
    expect(await code(svc.saveRoom(SCHOOL, residenceId, ROOM_A, saveResidenceRoomSchema.parse({ name: '101', beds: ['A'] }), ctx))).toBe('BED_OCCUPIED');
    ddb.query.mockImplementation(realQuery);
    expect(ddb.rows.get(ResidentialKeys.room(SCHOOL, residenceId, ROOM_A)).beds).toEqual(['A', 'B']);
  });

  it('a stay is refused when its room or residence changed after the bed check', async () => {
    flags({ acadResidential: 'enforce' });
    const { svc, ddb } = build();
    const residenceId = await setUp(svc);
    const stay = await svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_A, bed: 'A', startDate: '2026-12-17' }, ctx);
    const realGet = ddb.getItem.getMockImplementation();
    const staleRead = (key: string) => ddb.getItem.mockImplementation(async (c: unknown, t: string, k: string) => (k === key ? { ...(await realGet(c, t, k)), updatedAt: 'old' } : realGet(c, t, k)));

    staleRead(ResidentialKeys.room(SCHOOL, residenceId, ROOM_B));
    expect(await code(svc.start(SCHOOL, { studentId: S2, residenceId, roomId: ROOM_B, bed: 'A', startDate: '2026-12-17' }, ctx))).toBe('RESIDENTIAL_CHANGED');
    expect(await code(svc.move(SCHOOL, stay.residencyId, { residenceId, roomId: ROOM_B, bed: 'A', date: '2026-12-18' }, ctx))).toBe('RESIDENTIAL_CHANGED');
    staleRead(ResidentialKeys.residence(SCHOOL, residenceId));
    expect(await code(svc.start(SCHOOL, { studentId: S2, residenceId, roomId: ROOM_B, bed: 'A', startDate: '2026-12-17' }, ctx))).toBe('RESIDENTIAL_CHANGED');
    ddb.getItem.mockImplementation(realGet);

    expect(ddb.rows.has(ResidentialKeys.bedHold(SCHOOL, residenceId, ROOM_B, 'A'))).toBe(false);
    expect((await svc.move(SCHOOL, stay.residencyId, { residenceId, roomId: ROOM_B, bed: 'A', date: '2026-12-18' }, ctx)).bed).toBe('A');
  });
});

describe('leave of absence', () => {
  const leaveDto = (studentId: string, extra: Record<string, unknown> = {}) => createResidentialLeaveSchema.parse({
    studentId, expectedOut: '2026-12-19T09:00:00+05:45', expectedReturn: '2026-12-21T17:00:00+05:45', reason: 'Home visit', collectedBy: 'Mother', ...extra,
  });

  it('the request needs a return after the exit; past leaves are listed per student', () => {
    expect(createResidentialLeaveSchema.safeParse({ studentId: S1, expectedOut: '2026-12-21T09:00:00Z', expectedReturn: '2026-12-20T09:00:00Z', reason: 'x' }).success).toBe(false);
    expect(createResidentialLeaveSchema.safeParse({ studentId: S1, expectedOut: '2026-12-21', expectedReturn: '2026-12-22', reason: 'x' }).success).toBe(false);
    expect(listResidentialLeavesQuerySchema.parse({ overdue: 'true' })).toEqual({ status: 'open', overdue: true });
  });

  it('runs request, approval, exit and return, holding one open leave per student', async () => {
    flags({ acadResidential: 'enforce' });
    const { svc, leaves, ddb, events } = build();
    const residenceId = await setUp(svc);
    expect(await code(leaves.create(SCHOOL, leaveDto(S1), ctx))).toBe('NOT_RESIDENT');
    const stay = await svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_A, bed: 'A', startDate: '2026-12-10' }, ctx);

    const leave = await leaves.create(SCHOOL, leaveDto(S1, { expectedOut: '2026-11-28T09:00:00+05:45', expectedReturn: '2026-11-30T17:00:00+05:45' }), ctx);
    expect(leave).toMatchObject({ status: 'requested', residencyId: stay.residencyId, expectedOut: '2026-11-28T03:15:00.000Z', overdue: false });
    expect(await code(leaves.create(SCHOOL, leaveDto(S1), ctx))).toBe('RESIDENTIAL_LEAVE_OPEN');
    expect(await code(svc.end(SCHOOL, stay.residencyId, { endDate: '2026-12-20' }, ctx))).toBe('RESIDENTIAL_LEAVE_OPEN');
    expect(await code(leaves.markOut(SCHOOL, leave.leaveId, {}, ctx))).toBe('RESIDENTIAL_LEAVE_STATE');

    expect(await leaves.decide(SCHOOL, leave.leaveId, { decision: 'approve' }, ctx)).toMatchObject({ status: 'approved', decidedBy: 'u-1' });
    expect(await code(leaves.markOut(SCHOOL, leave.leaveId, { at: new Date(Date.now() + 3_600_000).toISOString() }, ctx))).toBe('TIME_IN_FUTURE');
    const out = await leaves.markOut(SCHOOL, leave.leaveId, { at: '2026-12-01T03:00:00Z' }, ctx);
    expect(out).toMatchObject({ status: 'out', actualOut: '2026-12-01T03:00:00.000Z', overdue: true });
    expect((await leaves.list(SCHOOL, listResidentialLeavesQuerySchema.parse({ overdue: 'true' }), ctx)).map((l) => [l.leaveId, l.studentName])).toEqual([[leave.leaveId, 'Kid 1']]);
    expect(await code(leaves.cancel(SCHOOL, leave.leaveId, {}, ctx))).toBe('RESIDENTIAL_LEAVE_STATE');
    expect(await code(leaves.markReturned(SCHOOL, leave.leaveId, { at: '2026-11-30T03:00:00Z' }, ctx))).toBe('RETURN_BEFORE_EXIT');

    expect(await leaves.markReturned(SCHOOL, leave.leaveId, { at: '2026-12-02T03:00:00Z' }, ctx)).toMatchObject({ status: 'returned', overdue: false });
    expect(ddb.rows.has(ResidentialKeys.openLeave(SCHOOL, S1))).toBe(false);
    expect(await leaves.list(SCHOOL, listResidentialLeavesQuerySchema.parse({}), ctx)).toEqual([]);
    expect(await code(leaves.list(SCHOOL, listResidentialLeavesQuerySchema.parse({ status: 'all' }), ctx))).toBe('STUDENT_REQUIRED');
    expect((await leaves.list(SCHOOL, listResidentialLeavesQuerySchema.parse({ status: 'all', studentId: S1 }), ctx)).map((l) => l.status)).toEqual(['returned']);
    expect(events.map((e) => e.action).filter((a) => a.startsWith('RESIDENTIAL_LEAVE'))).toEqual([
      'RESIDENTIAL_LEAVE_REQUESTED', 'RESIDENTIAL_LEAVE_APPROVED', 'RESIDENTIAL_LEAVE_OUT', 'RESIDENTIAL_LEAVE_RETURNED',
    ]);
    expect(await code(svc.end(SCHOOL, stay.residencyId, { endDate: '2026-12-20' }, ctx))).toBe('ok');
  });

  it('a rejected or cancelled leave frees the student; a stale status is refused', async () => {
    flags({ acadResidential: 'enforce' });
    const { svc, leaves, ddb } = build();
    const residenceId = await setUp(svc);
    await svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_A, bed: 'A', startDate: '2026-12-10' }, ctx);
    const first = await leaves.create(SCHOOL, leaveDto(S1), ctx);
    expect(await leaves.decide(SCHOOL, first.leaveId, { decision: 'reject', note: 'Exams on Sunday' }, ctx)).toMatchObject({ status: 'rejected', decisionNote: 'Exams on Sunday' });
    const second = await leaves.create(SCHOOL, leaveDto(S1), ctx);
    expect(await leaves.cancel(SCHOOL, second.leaveId, {}, ctx)).toMatchObject({ status: 'cancelled' });
    const third = await leaves.create(SCHOOL, leaveDto(S1), ctx);

    const key = ResidentialKeys.leave(SCHOOL, third.leaveId);
    const realGet = ddb.getItem.getMockImplementation();
    ddb.getItem.mockImplementation(async (c: unknown, t: string, k: string) => (k === key ? { ...(await realGet(c, t, k)), status: 'approved' } : realGet(c, t, k)));
    expect(await code(leaves.cancel(SCHOOL, third.leaveId, {}, ctx))).toBe('RESIDENTIAL_CHANGED');
    ddb.getItem.mockImplementation(realGet);
    expect(ddb.rows.get(ResidentialKeys.openLeave(SCHOOL, S1)).leaveId).toBe(third.leaveId);
    expect(await code(leaves.create(SCHOOL, leaveDto(S2), ctx))).toBe('NOT_RESIDENT');
  });
});

describe('review follow-ups', () => {
  it('a move during an open leave moves the leave with the stay', async () => {
    flags({ acadResidential: 'enforce' });
    const { svc, leaves } = build();
    const residenceId = await setUp(svc);
    const stay = await svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_A, bed: 'A', startDate: '2026-12-10' }, ctx);
    const leave = await leaves.create(SCHOOL, createResidentialLeaveSchema.parse({ studentId: S1, expectedOut: '2026-11-28T09:00:00Z', expectedReturn: '2026-11-30T09:00:00Z', reason: 'Home' }), ctx);
    const moved = await svc.move(SCHOOL, stay.residencyId, { residenceId, roomId: ROOM_B, bed: 'A', date: '2026-12-12' }, ctx);
    const [open] = await leaves.list(SCHOOL, listResidentialLeavesQuerySchema.parse({}), ctx);
    expect(open).toMatchObject({ leaveId: leave.leaveId, residencyId: moved.residencyId, residenceId });
  });

  it('closing a residence is refused when a stay was placed after the read', async () => {
    flags({ acadResidential: 'enforce' });
    const { svc, ddb } = build();
    const residenceId = await setUp(svc);
    const realQuery = ddb.query.getMockImplementation();
    await svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_A, bed: 'A', startDate: '2026-12-10' }, ctx);
    const key = ResidentialKeys.residence(SCHOOL, residenceId);
    expect(ddb.rows.get(key).placements).toBe(1);
    const realGet = ddb.getItem.getMockImplementation();
    ddb.getItem.mockImplementation(async (c: unknown, t: string, k: string) => {
      const row = await realGet(c, t, k);
      if (k !== key) return row;
      const { placements: _drop, ...before } = row;
      return before;
    });
    ddb.query.mockImplementation(async (c: unknown, t: string, prefix: string, ...rest: unknown[]) =>
      (prefix.startsWith('RES_BED_HOLD#') ? { items: [], hasMore: false } : realQuery(c, t, prefix, ...rest)));
    expect(await code(svc.updateResidence(SCHOOL, residenceId, { isActive: false }, ctx))).toBe('RESIDENTIAL_CHANGED');
    ddb.getItem.mockImplementation(realGet);
    ddb.query.mockImplementation(realQuery);
    expect(ddb.rows.get(key).isActive).toBe(true);
    expect(await code(svc.updateResidence(SCHOOL, residenceId, { name: 'Hostel A' }, ctx))).toBe('ok');
  });
});
