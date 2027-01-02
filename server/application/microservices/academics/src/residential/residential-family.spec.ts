import { ResidentialFamilyService } from './residential-family.service';
import { SCHOOL, S1, S2, S3, ROOM_A, ROOM_B, build, code, ctx, flags, setUp } from './residential.test-kit';

const soon = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const ask = () => ({ expectedOut: soon(24), expectedReturn: soon(72), reason: 'Home for the holiday' });
const on = () => flags({ acadResidential: 'on', acadResidentialFamily: 'on' });

async function rig() {
  const t = build();
  const residenceId = await setUp(t.svc);
  for (const [studentId, bed] of [[S1, 'A'], [S2, 'B']]) {
    await t.svc.start(SCHOOL, { studentId, residenceId, roomId: ROOM_A, bed, startDate: '2026-12-17' }, ctx);
  }
  const identity = { checkPermission: jest.fn().mockResolvedValue({ allowed: false }) };
  const messages = { send: jest.fn().mockResolvedValue({ status: 'queued' }) };
  const as = (role: string, studentIds: string[] = [S1], type = 'student', userId = ctx.userId) => {
    const scope = { resolveScope: jest.fn().mockResolvedValue({ type, role, studentIds, schoolId: SCHOOL }) };
    const service = new ResidentialFamilyService(t.ddb as never, scope as never, t.svc, t.leaves, identity as never, messages as never);
    const who = { ...ctx, userId };
    return {
      room: (school: string, student: string, _c?: unknown) => service.room(school, student, who),
      ask: (school: string, student: string, dto: never, _c?: unknown) => service.ask(school, student, dto, who),
      agree: (school: string, student: string, leaveId: string, dto: never, _c?: unknown) => service.agree(school, student, leaveId, dto, who),
      withdraw: (school: string, student: string, leaveId: string, _c?: unknown) => service.withdraw(school, student, leaveId, who),
    } as unknown as ResidentialFamilyService;
  };
  return { ...t, as, residenceId, identity, messages };
}

describe('the residence for the family', () => {
  beforeEach(on);

  it('is off until the switch is on', async () => {
    const t = await rig();
    flags({ acadResidential: 'on' });
    expect(await code(t.as('Student').room(SCHOOL, S1, ctx))).toBe('RESIDENTIAL_FAMILY_DISABLED');
  });

  it('shows a student their room with roommates by first name only, and nothing of another child', async () => {
    const t = await rig();
    const { room, passes } = await t.as('Student').room(SCHOOL, S1, ctx);
    expect(room).toEqual({ residenceName: 'Girls Hostel', roomName: '101', bed: 'A', roommates: [{ firstName: expect.any(String), bed: 'B' }] });
    expect(passes).toEqual([]);
    expect(await code(t.as('Student').room(SCHOOL, S3, ctx))).toBe('RESIDENTIAL_FAMILY_ONLY');
    expect(await code(t.as('Teacher', [S1], 'section').room(SCHOOL, S1, ctx))).toBe('RESIDENTIAL_FAMILY_ONLY');
  });

  it('tells the guardians of a waiting request, with no name or reason, and refuses a late agree', async () => {
    const t = await rig();
    const student = t.ddb.rows.get(`STUDENT#${S1}`) as { guardians?: unknown[] };
    Object.assign(student, { guardians: [{ guardianId: 'g1', userId: 'mum' }, { guardianId: 'g2', userId: 'blocked', contactRestricted: true }] });
    const made = await t.as('Student').ask(SCHOOL, S1, { ...ask(), expectedOut: soon(-1) }, ctx);
    expect(t.messages.send).toHaveBeenCalledTimes(1);
    const sent = t.messages.send.mock.calls[0][1];
    expect(sent).toMatchObject({ recipients: ['guardian:mum'], link: `/home?residence=${S1}` });
    expect(`${sent.title} ${sent.body}`).not.toContain('holiday');
    expect(await code(t.as('Parent').agree(SCHOOL, S1, made.leaveId, { decision: 'agree' }, ctx))).toBe('RESIDENTIAL_LEAVE_LAPSED');
    expect(await t.as('Parent').agree(SCHOOL, S1, made.leaveId, { decision: 'decline' }, ctx)).toMatchObject({ status: 'rejected' });
  });

  it('holds a student request until a guardian agrees', async () => {
    const t = await rig();
    const made = await t.as('Student').ask(SCHOOL, S1, ask(), ctx);
    expect(made).toMatchObject({ status: 'requested', familyAgreement: 'waiting' });
    expect(await code(t.leaves.decide(SCHOOL, made.leaveId, { decision: 'approve' }, ctx))).toBe('RESIDENTIAL_LEAVE_AWAITING_FAMILY');
    expect(await code(t.as('Student').agree(SCHOOL, S1, made.leaveId, { decision: 'agree' }, ctx))).toBe('RESIDENTIAL_GUARDIAN_ONLY');
    expect(await t.as('Parent').agree(SCHOOL, S1, made.leaveId, { decision: 'agree' }, ctx)).toMatchObject({ familyAgreement: 'agreed' });
    expect(await t.leaves.decide(SCHOOL, made.leaveId, { decision: 'approve' }, ctx)).toMatchObject({ status: 'approved' });
  });

  it('closes a declined or withdrawn request so another can be made', async () => {
    const t = await rig();
    const first = await t.as('Student').ask(SCHOOL, S1, ask(), ctx);
    expect(await t.as('Parent').agree(SCHOOL, S1, first.leaveId, { decision: 'decline' }, ctx)).toMatchObject({ status: 'rejected', familyAgreement: 'declined' });
    const second = await t.as('Parent').ask(SCHOOL, S1, ask(), ctx);
    expect(second.familyAgreement).toBe('agreed');
    expect(await t.as('Student').withdraw(SCHOOL, S1, second.leaveId, ctx)).toMatchObject({ status: 'cancelled' });
    expect(await t.as('Student').ask(SCHOOL, S1, ask(), ctx)).toMatchObject({ status: 'requested' });
  });

  it('refuses a restricted guardian and a return already past', async () => {
    const t = await rig();
    expect(await code(t.as('Parent').ask(SCHOOL, S1, { ...ask(), expectedOut: soon(-48), expectedReturn: soon(-24) }, ctx))).toBe('RESIDENTIAL_LEAVE_PAST');
    const get = t.ddb.getItem as jest.Mock;
    const real = get.getMockImplementation()!;
    get.mockImplementation(async (...args: unknown[]) => (String(args[2]).startsWith('STUDENT#')
      ? { guardians: [{ userId: ctx.userId, contactRestricted: true }] }
      : real(...args)));
    expect(await code(t.as('Parent').room(SCHOOL, S1, ctx))).toBe('RESIDENTIAL_FAMILY_ONLY');
    get.mockImplementation(async (...args: unknown[]) => (String(args[2]).startsWith('STUDENT#')
      ? { guardians: [{ guardianId: 'g-1', userId: ctx.userId }], recordAccessBlocks: [{ guardianId: 'g-1', userId: ctx.userId }] }
      : real(...args)));
    expect(await code(t.as('Parent').room(SCHOOL, S1, ctx))).toBe('RESIDENTIAL_FAMILY_ONLY');
  });

  it('takes no family write at an archived school, and still reads', async () => {
    const t = await rig();
    const made = await t.as('Student').ask(SCHOOL, S1, ask(), ctx);
    t.identity.checkPermission.mockResolvedValue({ allowed: false, reason: 'SCHOOL_ARCHIVED' });
    expect(await code(t.as('Parent').agree(SCHOOL, S1, made.leaveId, { decision: 'agree' }, ctx))).toBe('SCHOOL_ARCHIVED');
    expect(await code(t.as('Student').withdraw(SCHOOL, S1, made.leaveId, ctx))).toBe('SCHOOL_ARCHIVED');
    expect(await code(t.as('Student').ask(SCHOOL, S1, ask(), ctx))).toBe('SCHOOL_ARCHIVED');
    expect((await t.as('Student').room(SCHOOL, S1, ctx)).passes).toHaveLength(1);
  });

  it('does not take back a pass the school made, or a guardian\'s for the student', async () => {
    const t = await rig();
    const school = await t.leaves.create(SCHOOL, { studentId: S1, ...ask() }, ctx);
    expect(await code(t.as('Parent').withdraw(SCHOOL, S1, school.leaveId, ctx))).toBe('RESIDENTIAL_LEAVE_NOT_YOURS');
    await t.leaves.cancel(SCHOOL, school.leaveId, {}, ctx);
    const parents = await t.as('Parent', [S1], 'student', 'parent-1').ask(SCHOOL, S1, ask(), ctx);
    expect(await code(t.as('Student', [S1], 'student', 'student-1').withdraw(SCHOOL, S1, parents.leaveId, ctx))).toBe('RESIDENTIAL_LEAVE_NOT_YOURS');
    expect(await t.as('Parent', [S1], 'student', 'parent-2').withdraw(SCHOOL, S1, parents.leaveId, ctx)).toMatchObject({ status: 'cancelled' });
  });

  it('refuses another child\'s pass on agree and withdraw', async () => {
    const t = await rig();
    const others = await t.as('Student', [S2]).ask(SCHOOL, S2, ask(), ctx);
    expect(await code(t.as('Parent').agree(SCHOOL, S1, others.leaveId, { decision: 'agree' }, ctx))).toBe('RESIDENTIAL_LEAVE_NOT_FOUND');
    expect(await code(t.as('Parent').withdraw(SCHOOL, S1, others.leaveId, ctx))).toBe('RESIDENTIAL_LEAVE_NOT_FOUND');
  });

  it('shows neither a stay at another school nor roommates from another room', async () => {
    const t = await rig();
    t.student(S3, 'female');
    await t.svc.start(SCHOOL, { studentId: S3, residenceId: t.residenceId, roomId: ROOM_B, bed: 'A', startDate: '2026-12-17' }, ctx);
    expect((await t.as('Student').room(SCHOOL, S1, ctx)).room!.roommates.map((r) => r.bed)).toEqual(['B']);
    const key = `RES_STUDENT#${S1}`;
    t.ddb.rows.set(key, { ...t.ddb.rows.get(key), schoolId: 'another-school' });
    expect((await t.as('Student').room(SCHOOL, S1, ctx)).room).toBeNull();
  });
});
