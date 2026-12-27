/**
 * #1947 — wardens: staff assigned to a residence keep it (roll call, leave
 * exits and returns, its rooms and boarders) without a school-administration
 * role, and only that residence. Staged behind `acadWardens`.
 */
import 'reflect-metadata';
import { saveRollCallSchema, updateResidenceSchema } from '@aibrains/shared-types';
import { localIsoDate } from '@app/common-utils';
import { RESIDENCE_WARDEN_ACCESS_KEY } from '../common/decorators/residence-warden-access.decorator';
import { ResidentialController } from './residential.controller';
import { ResidentialRollCallController } from './residential-roll-call.controller';
import { ResidentialRollCallService } from './residential-roll-call.service';
import { ROOM_A, S1, S2, SCHOOL, build, code, ctx, flags, setUp } from './residential.test-kit';

const TZ = 'Asia/Kathmandu';
const WARDEN = 'staff-warden-1';

afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

async function hostels(flagsOn: Record<string, string> = { acadWardens: 'on' }) {
  flags({ acadResidential: 'on', acadRollCall: 'on', ...flagsOn });
  const t = build();
  const rc = new ResidentialRollCallService(t.ddb, { getTenantTimezone: jest.fn().mockResolvedValue(TZ) } as any, t.audit, t.svc);
  const mine = await setUp(t.svc, ['female']);
  const other = (await t.svc.createResidence(SCHOOL, { name: 'Boys Hostel', restrictedTo: ['male'] }, ctx)).residenceId;
  await t.svc.saveRoom(SCHOOL, other, ROOM_A, { name: '201', beds: ['A'], status: 'available' }, ctx);
  await t.svc.updateResidence(SCHOOL, mine, updateResidenceSchema.parse({ wardenStaffIds: [WARDEN] }), ctx);
  const today = localIsoDate(TZ);
  await t.svc.start(SCHOOL, { studentId: S1, residenceId: mine, roomId: ROOM_A, bed: 'A', startDate: '2026-04-01' }, ctx);
  await t.svc.start(SCHOOL, { studentId: S2, residenceId: other, roomId: ROOM_A, bed: 'A', startDate: '2026-04-01' }, ctx);
  const now = Date.now();
  const leave = (studentId: string) => t.leaves.create(SCHOOL, { studentId, expectedOut: new Date(now - 3_600_000).toISOString(), expectedReturn: new Date(now + 86_400_000).toISOString(), reason: 'home' }, ctx)
    .then((l) => t.leaves.decide(SCHOOL, l.leaveId, { decision: 'approve' }, ctx));
  const [mineLeave, otherLeave] = [await leave(S1), await leave(S2)];
  // From here on the caller is a teacher who keeps the girls' hostel.
  t.scope.resolveScope.mockResolvedValue({ type: 'section', schoolId: SCHOOL, role: 'Teacher', sectionIds: [], studentIds: [] });
  t.identity.getUserRole.mockResolvedValue({ role: 'Teacher', staffId: WARDEN });
  return { ...t, rc, mine, other, today, mineLeave, otherLeave };
}

describe('wardens', () => {
  it('nobody is a warden while acadWardens is off', async () => {
    const t = await hostels({});
    expect(await code(t.svc.listResidences(SCHOOL, ctx))).toBe('RESIDENTIAL_FORBIDDEN');
    expect(await t.wardens.grants(ctx, SCHOOL)).toBe(false);
  });

  it('a warden sees only the residences they keep, with their rooms and boarders', async () => {
    const t = await hostels();
    expect(await t.wardens.grants(ctx, SCHOOL)).toBe(true);
    expect((await t.svc.listResidences(SCHOOL, ctx)).map((r) => r.residenceId)).toEqual([t.mine]);
    expect((await t.svc.occupancy(SCHOOL, t.mine, ctx)).residence.wardenStaffIds).toEqual([WARDEN]);
    expect(await code(t.svc.occupancy(SCHOOL, t.other, ctx))).toBe('NOT_YOUR_RESIDENCE');
    expect((await t.svc.listResidencies(SCHOOL, { status: 'active' } as any, ctx)).map((r) => r.studentId)).toEqual([S1]);
  });

  it('a warden takes roll call in their residence only, and their alerts cover it alone', async () => {
    const t = await hostels();
    const sheet = await t.rc.save(SCHOOL, t.mine, t.today, 'night', saveRollCallSchema.parse({ version: 0, marks: [{ studentId: S1, mark: 'present' }] }), ctx);
    expect(sheet.version).toBe(1);
    expect(await code(t.rc.sheet(SCHOOL, t.other, t.today, 'night', ctx))).toBe('NOT_YOUR_RESIDENCE');
    expect(await code(t.rc.save(SCHOOL, t.other, t.today, 'night', saveRollCallSchema.parse({ version: 0, marks: [{ studentId: S2, mark: 'absent' }] }), ctx))).toBe('NOT_YOUR_RESIDENCE');
    const alerts = await t.rc.alerts(SCHOOL, { date: t.today, session: 'night' }, ctx);
    expect(alerts.notTaken).toEqual([]);
  });

  it('a warden records exits and returns for their boarders; deciding and everything else stays with the administration', async () => {
    const t = await hostels();
    expect((await t.leaves.list(SCHOOL, { status: 'open' } as any, ctx)).map((l) => l.leaveId)).toEqual([t.mineLeave.leaveId]);
    expect((await t.leaves.markOut(SCHOOL, t.mineLeave.leaveId, {}, ctx)).status).toBe('out');
    expect((await t.leaves.markReturned(SCHOOL, t.mineLeave.leaveId, {}, ctx)).status).toBe('returned');
    expect(await code(t.leaves.markOut(SCHOOL, t.otherLeave.leaveId, {}, ctx))).toBe('NOT_YOUR_RESIDENCE');
    expect(await code(t.leaves.extend(SCHOOL, t.otherLeave.leaveId, { expectedReturn: '2099-01-01T00:00:00.000Z' }, ctx))).toBe('NOT_YOUR_RESIDENCE');
    expect(await code(t.leaves.decide(SCHOOL, t.otherLeave.leaveId, { decision: 'reject' }, ctx))).toBe('RESIDENTIAL_FORBIDDEN');
    expect(await code(t.svc.createResidence(SCHOOL, { name: 'Annex' }, ctx))).toBe('RESIDENTIAL_FORBIDDEN');
    expect(await code(t.svc.end(SCHOOL, (await t.svc.listResidencies(SCHOOL, { status: 'active' } as any, ctx))[0].residencyId, { endDate: t.today } as any, ctx))).toBe('RESIDENTIAL_FORBIDDEN');
  });

  it('with acadWardenDecides on, a residence head decides passes and gives beds in their own residences only', async () => {
    const t = await hostels({ acadWardens: 'on', acadWardenDecides: 'on' });
    const allowed = () => Promise.resolve({ allowed: false });
    t.identity.checkPermission = jest.fn(allowed);
    const ask = async (leaveId: string) => {
      const key = [...t.ddb.rows.keys()].find((k) => k.endsWith(leaveId) && k.startsWith('RES_LEAVE#'))!;
      t.ddb.rows.set(key, { ...t.ddb.rows.get(key), status: 'requested' });
    };
    await ask(t.mineLeave.leaveId);
    await ask(t.otherLeave.leaveId);
    expect((await t.leaves.decide(SCHOOL, t.mineLeave.leaveId, { decision: 'approve' }, ctx)).status).toBe('approved');
    expect(await code(t.leaves.decide(SCHOOL, t.otherLeave.leaveId, { decision: 'approve' }, ctx))).toBe('NOT_YOUR_RESIDENCE');
    const bed = { studentId: 'student-3', roomId: ROOM_A, bed: 'B', startDate: '2026-04-02' };
    expect(await code(t.svc.start(SCHOOL, { ...bed, residenceId: t.other }, ctx))).toBe('NOT_YOUR_RESIDENCE');
    expect(await code(t.svc.start(SCHOOL, { ...bed, residenceId: t.mine }, ctx))).toBe('STUDENT_NOT_FOUND');
    const child = `STUDENT#${S1}`;
    t.ddb.rows.set(child, { ...t.ddb.rows.get(child), guardians: [{ userId: ctx.userId }] });
    await ask(t.mineLeave.leaveId);
    expect(await code(t.leaves.decide(SCHOOL, t.mineLeave.leaveId, { decision: 'approve' }, ctx))).toBe('RESIDENTIAL_OWN_CHILD');
    expect(await code(t.svc.start(SCHOOL, { ...bed, studentId: S1, residenceId: t.mine }, ctx))).toBe('RESIDENTIAL_OWN_CHILD');
    expect(await code(t.leaves.extend(SCHOOL, t.mineLeave.leaveId, { expectedReturn: '2099-01-01T00:00:00.000Z' }, ctx))).toBe('RESIDENTIAL_OWN_CHILD');
    t.identity.checkPermission = jest.fn(() => Promise.resolve({ allowed: false, reason: 'SCHOOL_ARCHIVED' }));
    expect(await code(t.svc.start(SCHOOL, { ...bed, residenceId: t.mine }, ctx))).toBe('SCHOOL_ARCHIVED');
  });

  it('a parent acting role or a removed assignment makes no warden', async () => {
    const t = await hostels();
    t.identity.getUserRole.mockResolvedValue({ role: 'Parent', staffId: WARDEN });
    expect(await t.wardens.grants(ctx, SCHOOL)).toBe(false);
    t.identity.getUserRole.mockResolvedValue({ role: 'Teacher', staffId: WARDEN });
    t.scope.resolveScope.mockResolvedValue({ type: 'school', schoolId: SCHOOL, role: 'Principal' });
    await t.svc.updateResidence(SCHOOL, t.mine, updateResidenceSchema.parse({ wardenStaffIds: [] }), ctx);
    expect(t.ddb.rows.get(`RESIDENCE#${SCHOOL}#${t.mine}`)).not.toHaveProperty('wardenStaffIds');
    expect(await t.wardens.grants(ctx, SCHOOL)).toBe(false);
  });

  it('only staff of the school can be named wardens', async () => {
    const t = await hostels();
    t.scope.resolveScope.mockResolvedValue({ type: 'school', schoolId: SCHOOL, role: 'Principal' });
    expect(await code(t.svc.updateResidence(SCHOOL, t.other, updateResidenceSchema.parse({ wardenStaffIds: ['stranger-1'] }), ctx))).toBe('WARDEN_NOT_STAFF');
    t.identity.getStaffIfExists.mockResolvedValueOnce({ staffId: 'staff-2', primarySchoolId: 'elsewhere', schoolAssignments: [] });
    expect(await code(t.svc.createResidence(SCHOOL, { name: 'Annex', wardenStaffIds: ['staff-2'] }, ctx))).toBe('WARDEN_NOT_STAFF');
    t.identity.getStaffIfExists.mockRejectedValueOnce(new Error('down'));
    expect(await code(t.svc.createResidence(SCHOOL, { name: 'Annex', wardenStaffIds: ['staff-3'] }, ctx))).toBe('STAFF_LOOKUP_UNAVAILABLE');
    expect(updateResidenceSchema.safeParse({ wardenStaffIds: ['a', 'a'] }).success).toBe(false);
  });

  it('only the warden routes carry the warden grant', () => {
    const marked = (proto: object, h: string) => !!Reflect.getMetadata(RESIDENCE_WARDEN_ACCESS_KEY, (proto as any)[h]);
    const rc = ResidentialRollCallController.prototype;
    expect(['sheet', 'save', 'alerts'].every((h) => marked(rc, h))).toBe(true);
    const r = ResidentialController.prototype;
    const granted = Object.getOwnPropertyNames(r).filter((h) => h !== 'constructor' && marked(r, h)).sort();
    expect(granted).toEqual(['decideLeave', 'extendLeave', 'start', 'hostelFeePreview', 'leaveOut', 'leaveReturn', 'listLeaves', 'listResidences', 'listResidencies', 'occupancy'].sort());
  });
});
