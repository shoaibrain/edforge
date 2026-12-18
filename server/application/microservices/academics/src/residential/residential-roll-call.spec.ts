/**
 * #1947 — roll call: the roster for a night, marks saved in parts under a
 * version, leaves that account for a student, and the school's alerts.
 */
import 'reflect-metadata';
import { rollCallAlertsQuerySchema, saveRollCallSchema } from '@aibrains/shared-types';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { localIsoDate } from '@app/common-utils';
import { ResidentialRollCallController } from './residential-roll-call.controller';
import { ResidentialRollCallService, leaveCovers, stayCovers } from './residential-roll-call.service';
import { ROOM_A, ROOM_B, S1, S2, SCHOOL, build, code, ctx, flags, setUp } from './residential.test-kit';

const TZ = 'Asia/Kathmandu';
const S4 = 'cccccccc-0000-4000-8000-000000000004';

afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

async function boarding(timeZone: string | null = TZ) {
  flags({ acadResidential: 'on', acadRollCall: 'on' });
  const t = build();
  t.student(S4, 'female');
  const identity = { getTenantTimezone: jest.fn().mockResolvedValue(timeZone) };
  const rc = new ResidentialRollCallService(t.ddb, identity as any, t.audit, t.svc);
  const residenceId = await setUp(t.svc);
  const today = localIsoDate(TZ);
  const s1 = await t.svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_A, bed: 'A', startDate: addDays(today, -30) }, ctx);
  const s2 = await t.svc.start(SCHOOL, { studentId: S2, residenceId, roomId: ROOM_A, bed: 'B', startDate: addDays(today, -30) }, ctx);
  const s4 = await t.svc.start(SCHOOL, { studentId: S4, residenceId, roomId: ROOM_B, bed: 'A', startDate: addDays(today, -30) }, ctx);
  return { ...t, rc, residenceId, today, stays: { s1, s2, s4 } };
}

const save = (marks: Array<{ studentId: string; mark: string; note?: string }>, version = 0) => saveRollCallSchema.parse({ version, marks });

describe('roll call rules', () => {
  it('a stay covers the nights from its start to the night before it ends or moves', () => {
    expect(stayCovers({ startDate: '2026-04-01' }, '2026-04-01')).toBe(true);
    expect(stayCovers({ startDate: '2026-04-01', endDate: '2026-05-10' }, '2026-05-09')).toBe(true);
    expect(stayCovers({ startDate: '2026-04-01', endDate: '2026-05-10' }, '2026-05-10')).toBe(false);
    expect(stayCovers({ startDate: '2026-04-02' }, '2026-04-01')).toBe(false);
  });

  it('a leave covers from its exit day to the night before its return, in the school\'s time zone', () => {
    // 2026-05-01T20:00Z is 1:45 on 2 May in Kathmandu.
    const leave = { status: 'approved' as const, expectedOut: '2026-05-01T20:00:00Z', expectedReturn: '2026-05-04T06:00:00Z' };
    expect(leaveCovers(leave, '2026-05-01', TZ)).toBe(false);
    expect(leaveCovers(leave, '2026-05-02', TZ)).toBe(true);
    expect(leaveCovers(leave, '2026-05-03', TZ)).toBe(true);
    expect(leaveCovers(leave, '2026-05-04', TZ)).toBe(false);
    expect(leaveCovers({ ...leave, status: 'requested' }, '2026-05-02', TZ)).toBe(false);
    expect(leaveCovers({ ...leave, status: 'out', actualOut: '2026-05-02T03:00:00Z' }, '2026-05-09', TZ)).toBe(true);
    expect(leaveCovers({ ...leave, status: 'returned', actualOut: '2026-05-02T03:00:00Z', actualReturn: '2026-05-03T03:00:00Z' }, '2026-05-03', TZ)).toBe(false);
  });

  it('marks are unique per student; reads ask students:view and the save students:edit', () => {
    expect(saveRollCallSchema.safeParse({ version: 0, marks: [{ studentId: S1, mark: 'present' }, { studentId: S1, mark: 'absent' }] }).success).toBe(false);
    expect(rollCallAlertsQuerySchema.parse({ date: '2026-05-01' }).session).toBe('night');
    const perm = (h: keyof ResidentialRollCallController) => Reflect.getMetadata(PERMISSION_KEY, ResidentialRollCallController.prototype[h]);
    expect(perm('sheet')).toEqual({ resource: 'students', action: 'view' });
    expect(perm('alerts')).toEqual({ resource: 'students', action: 'view' });
    expect(perm('save')).toEqual({ resource: 'students', action: 'edit' });
  });
});

describe('ResidentialRollCallService', () => {
  it('needs acadRollCall, a valid date and session, and the school time zone', async () => {
    const t = await boarding(null);
    expect(await code(t.rc.sheet(SCHOOL, t.residenceId, t.today, 'night', ctx))).toBe('TIMEZONE_UNAVAILABLE');
    expect(await code(t.rc.sheet(SCHOOL, t.residenceId, t.today, 'noon', ctx))).toBe('ROLL_CALL_KEY_INVALID');
    flags({ acadResidential: 'on' });
    expect(await code(t.rc.sheet(SCHOOL, t.residenceId, t.today, 'night', ctx))).toBe('ROLL_CALL_DISABLED');
  });

  it('the sheet lists who slept here that night, and a save is versioned, merged and limited to them', async () => {
    const t = await boarding();
    const blank = await t.rc.sheet(SCHOOL, t.residenceId, t.today, 'night', ctx);
    expect(blank.version).toBe(0);
    expect(blank.residents.map((r) => r.studentId).sort()).toEqual([S1, S2, S4].sort());
    expect(blank.counts).toMatchObject({ residents: 3, unmarked: 3 });

    expect(await code(t.rc.save(SCHOOL, t.residenceId, addDays(t.today, 1), 'night', save([{ studentId: S1, mark: 'present' }]), ctx))).toBe('ROLL_CALL_FUTURE');
    expect(await code(t.rc.save(SCHOOL, t.residenceId, t.today, 'night', save([{ studentId: 'cccccccc-0000-4000-8000-000000000003', mark: 'present' }]), ctx))).toBe('NOT_IN_RESIDENCE');

    const first = await t.rc.save(SCHOOL, t.residenceId, t.today, 'night', save([{ studentId: S1, mark: 'present' }]), ctx);
    expect(first.version).toBe(1);
    expect(await code(t.rc.save(SCHOOL, t.residenceId, t.today, 'night', save([{ studentId: S2, mark: 'present' }], 0), ctx))).toBe('ROLL_CALL_CHANGED');
    const second = await t.rc.save(SCHOOL, t.residenceId, t.today, 'night', save([{ studentId: S2, mark: 'late', note: 'bus' }], 1), ctx);
    expect(second.counts).toMatchObject({ present: 1, late: 1, unmarked: 1 });
    expect(second.takenBy).toBe(ctx.userId);
    expect(t.events.at(-1)).toMatchObject({ action: 'RESIDENTIAL_ROLL_CALL_SAVED' });
    // Morning is its own sheet.
    expect((await t.rc.sheet(SCHOOL, t.residenceId, t.today, 'morning', ctx)).version).toBe(0);
  });

  it('a student who moved out that day is not on that night\'s roster', async () => {
    const t = await boarding();
    const other = (await t.svc.createResidence(SCHOOL, { name: 'Annexe' }, ctx)).residenceId;
    await t.svc.saveRoom(SCHOOL, other, ROOM_B, { name: '1', beds: ['A'], status: 'available' }, ctx);
    await t.svc.move(SCHOOL, t.stays.s4.residencyId, { residenceId: other, roomId: ROOM_B, bed: 'A', date: t.today }, ctx);
    expect((await t.rc.sheet(SCHOOL, t.residenceId, t.today, 'night', ctx)).residents.map((r) => r.studentId)).not.toContain(S4);
    expect((await t.rc.sheet(SCHOOL, t.residenceId, addDays(t.today, -1), 'night', ctx)).residents.map((r) => r.studentId)).toContain(S4);
    expect((await t.rc.sheet(SCHOOL, other, t.today, 'night', ctx)).residents.map((r) => r.studentId)).toEqual([S4]);
  });

  it('a student out on leave is accounted for: no absence count and no alert; others absent are alerted', async () => {
    const t = await boarding();
    const now = Date.now();
    const leave = await t.leaves.create(SCHOOL, { studentId: S2, expectedOut: new Date(now - 3_600_000).toISOString(), expectedReturn: new Date(now + 3 * 86_400_000).toISOString(), reason: 'home' }, ctx);
    await t.leaves.decide(SCHOOL, leave.leaveId, { decision: 'approve' }, ctx);
    await t.leaves.markOut(SCHOOL, leave.leaveId, {}, ctx);

    const sheet = await t.rc.save(SCHOOL, t.residenceId, t.today, 'night', save([
      { studentId: S1, mark: 'absent', note: 'not in room' },
      { studentId: S2, mark: 'absent' },
    ]), ctx);
    expect(sheet.residents.find((r) => r.studentId === S2)?.leave).toEqual({ leaveId: leave.leaveId, status: 'out' });
    expect(sheet.counts).toMatchObject({ onLeave: 1, absent: 1, unmarked: 1 });

    const other = (await t.svc.createResidence(SCHOOL, { name: 'Annexe' }, ctx)).residenceId;
    await t.svc.saveRoom(SCHOOL, other, ROOM_B, { name: '1', beds: ['A'], status: 'available' }, ctx);
    t.student('cccccccc-0000-4000-8000-000000000005', 'male');
    await t.svc.start(SCHOOL, { studentId: 'cccccccc-0000-4000-8000-000000000005', residenceId: other, roomId: ROOM_B, bed: 'A', startDate: t.today }, ctx);

    const alerts = await t.rc.alerts(SCHOOL, rollCallAlertsQuerySchema.parse({ date: t.today }), ctx);
    expect(alerts.absent).toEqual([{ studentId: S1, studentName: 'Kid 1', residenceId: t.residenceId, residenceName: 'Girls Hostel', note: 'not in room' }]);
    expect(alerts.notTaken).toEqual([{ residenceId: other, residenceName: 'Annexe', residents: 1 }]);
  });
});
