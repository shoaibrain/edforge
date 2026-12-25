import { ResidentialFamilyService } from './residential-family.service';
import { SCHOOL, S1, S2, S3, ROOM_A, build, code, ctx, flags, setUp } from './residential.test-kit';

const soon = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const ask = () => ({ expectedOut: soon(24), expectedReturn: soon(72), reason: 'Home for the holiday' });
const on = () => flags({ acadResidential: 'on', acadResidentialFamily: 'on' });

async function rig() {
  const t = build();
  const residenceId = await setUp(t.svc);
  for (const [studentId, bed] of [[S1, 'A'], [S2, 'B']]) {
    await t.svc.start(SCHOOL, { studentId, residenceId, roomId: ROOM_A, bed, startDate: '2026-12-17' }, ctx);
  }
  const as = (role: string, studentIds: string[] = [S1], type = 'student') => {
    const scope = { resolveScope: jest.fn().mockResolvedValue({ type, role, studentIds, schoolId: SCHOOL }) };
    return new ResidentialFamilyService(t.ddb as never, scope as never, t.svc, t.leaves);
  };
  return { ...t, as };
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
  });
});
