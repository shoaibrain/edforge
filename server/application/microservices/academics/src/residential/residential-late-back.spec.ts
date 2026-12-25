import { ResidentialLateBackHandler, lateBackItem } from './residential-late-back';
import { SCHOOL, S1, ROOM_A, build, code, ctx, flags, setUp } from './residential.test-kit';

const COLLECTOR = 'dddddddd-0000-4000-8000-000000000001';
const soon = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const on = () => flags({ acadResidential: 'on', acadResidentialLateBack: 'on', acadCollectors: 'on' });

async function rig() {
  const t = build();
  const residenceId = await setUp(t.svc);
  await t.svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_A, bed: 'A', startDate: '2026-12-17' }, ctx);
  const pass = (extra: object = {}) => t.leaves.create(SCHOOL, { studentId: S1, expectedOut: soon(-1), expectedReturn: soon(2), reason: 'Home', ...extra }, ctx);
  return { ...t, pass };
}

describe('a pass names a listed collector', () => {
  beforeEach(on);

  it('refuses a typed name and a person not on the list, and fills the name from the list', async () => {
    const t = await rig();
    expect(await code(t.pass({ collectedBy: 'An uncle' }))).toBe('COLLECTOR_NOT_ON_LIST');
    expect(await code(t.pass({ collectorId: COLLECTOR }))).toBe('COLLECTOR_NOT_ON_LIST');
    t.collectors.listCollectorsForRiders.mockResolvedValue({ [S1]: { items: [{ collectorId: COLLECTOR, name: 'Sam Carter' }] } });
    expect(await t.pass({ collectorId: COLLECTOR })).toMatchObject({ collectorId: COLLECTOR, collectedBy: 'Sam Carter' });
  });

  it('checks the list again at the exit', async () => {
    const t = await rig();
    t.collectors.listCollectorsForRiders.mockResolvedValue({ [S1]: { items: [{ collectorId: COLLECTOR, name: 'Sam Carter' }] } });
    const made = await t.pass({ collectorId: COLLECTOR });
    await t.leaves.decide(SCHOOL, made.leaveId, { decision: 'approve' }, ctx);
    t.collectors.listCollectorsForRiders.mockResolvedValue({ [S1]: { items: [] } });
    expect(await code(t.leaves.markOut(SCHOOL, made.leaveId, {}, ctx))).toBe('COLLECTOR_NOT_ON_LIST');
  });

  it('leaves free text alone while the switch is off', async () => {
    flags({ acadResidential: 'on' });
    const t = await rig();
    expect(await t.pass({ collectedBy: 'An uncle' })).toMatchObject({ collectedBy: 'An uncle' });
  });
});

describe('not back from a pass', () => {
  beforeEach(on);

  async function out() {
    const t = await rig();
    const made = await t.pass();
    await t.leaves.decide(SCHOOL, made.leaveId, { decision: 'approve' }, ctx);
    await t.leaves.markOut(SCHOOL, made.leaveId, {}, ctx);
    const item = [...t.ddb.rows.values()].find((r) => r.kind === 'RESIDENTIAL_LATE_BACK');
    const student = t.ddb.rows.get(`STUDENT#${S1}`);
    t.ddb.rows.set(`STUDENT#${S1}`, { ...student, guardians: [{ userId: 'g1' }, { userId: 'g2', contactRestricted: true }] });
    const messages = { send: jest.fn().mockResolvedValue({ status: 'sent' }) };
    const run = (at: string) => new ResidentialLateBackHandler(
      { getSystemClient: () => ({}) as never, getItem: t.ddb.getItem, updateItem: t.ddb.updateItem } as never, messages, () => new Date(at),
    ).handle(item);
    return { ...t, made, item, messages, run };
  }

  it('is watched from the exit and tells the unrestricted guardians once', async () => {
    const t = await out();
    expect(t.item.nextAttemptAt).toBe(t.made.expectedReturn);
    await expect(t.run(soon(0))).rejects.toThrow('not yet');
    expect(await t.run(soon(3))).toBe('told');
    expect(t.messages.send.mock.calls[0][1]).toMatchObject({ recipients: ['guardian:g1'], dedupeKey: t.made.leaveId, category: 'reminder' });
    expect(await t.run(soon(3))).toBe('skipped');
    expect(t.messages.send).toHaveBeenCalledTimes(1);
  });

  it('says nothing once the student is back', async () => {
    const t = await out();
    await t.leaves.markReturned(SCHOOL, t.made.leaveId, {}, ctx);
    expect(await t.run(soon(3))).toBe('skipped');
    expect(t.messages.send).not.toHaveBeenCalled();
  });

  it('keys one item to the pass', () => {
    expect(lateBackItem('t', { schoolId: SCHOOL, leaveId: 'l1', dueAt: soon(1) }).entityKey).toContain('late-back:l1');
  });
});
