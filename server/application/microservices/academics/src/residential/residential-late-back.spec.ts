import { ResidentialLateBackHandler, lateBackItems } from './residential-late-back';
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
    const items = () => [...t.ddb.rows.values()].filter((r) => r.kind === 'RESIDENTIAL_LATE_BACK');
    const residenceKey = [...t.ddb.rows.keys()].find((k) => k.startsWith(`RESIDENCE#${SCHOOL}#`))!;
    t.ddb.rows.set(residenceKey, { ...t.ddb.rows.get(residenceKey), wardenStaffIds: ['w1'] });
    const student = t.ddb.rows.get(`STUDENT#${S1}`);
    t.ddb.rows.set(`STUDENT#${S1}`, { ...student, guardians: [{ userId: 'g1' }, { userId: 'g2', contactRestricted: true }] });
    const messages = { send: jest.fn().mockResolvedValue({ status: 'sent' }) };
    const handler = (at: string) => new ResidentialLateBackHandler(
      { getSystemClient: () => ({}) as never, getItem: t.ddb.getItem, updateItem: t.ddb.updateItem } as never, messages, () => new Date(at),
    );
    const run = (stage: string, at: string) => handler(at).handle(items().find((r) => r.payload.stage === stage));
    const safe = () => handler(soon(4)).backSafe([...t.ddb.rows.values()].find((r) => r.kind === 'RESIDENTIAL_BACK_SAFE'));
    const told = () => messages.send.mock.calls.map((c) => c[1]);
    return { ...t, made, items, run, safe, told };
  }

  it('tells the warden at the due time and the unrestricted guardian an hour later, through quiet hours', async () => {
    const t = await out();
    expect(t.items().map((r) => Date.parse(r.nextAttemptAt) - Date.parse(t.made.expectedReturn))).toEqual([0, 3_600_000]);
    await expect(t.run('family', soon(2.5))).rejects.toThrow('not yet');
    expect(await t.run('warden', soon(2.1))).toBe('told');
    expect(await t.run('family', soon(3.5))).toBe('told');
    expect(t.told().map((m) => m.recipients)).toEqual([['staff:w1'], ['guardian:g1']]);
    expect(t.told().every((m) => m.timeCritical === true)).toBe(true);
  });

  it('sends back safely to those alerted and no others', async () => {
    const t = await out();
    await t.run('warden', soon(2.1));
    await t.leaves.markReturned(SCHOOL, t.made.leaveId, {}, ctx);
    expect(await t.run('family', soon(3.5))).toBe('skipped');
    expect(await t.safe()).toBe('told');
    expect(t.told()[1]).toMatchObject({ recipients: ['staff:w1'], source: 'residential.back_safe' });
  });

  it('says nothing when the student is back in time', async () => {
    const t = await out();
    await t.leaves.markReturned(SCHOOL, t.made.leaveId, {}, ctx);
    expect(await t.run('warden', soon(2.1))).toBe('skipped');
    expect([...t.ddb.rows.values()].some((r) => r.kind === 'RESIDENTIAL_BACK_SAFE')).toBe(false);
  });

  it('moves the checks with an extended pass', async () => {
    const t = await out();
    expect(await code(t.leaves.extend(SCHOOL, t.made.leaveId, { expectedReturn: soon(1) }, ctx))).toBe('RETURN_NOT_LATER');
    await t.leaves.extend(SCHOOL, t.made.leaveId, { expectedReturn: soon(8) }, ctx);
    expect(await t.run('warden', soon(2.1))).toBe('skipped');
    expect(t.items()).toHaveLength(4);
  });

  it('keys each check to its pass, stage and return', () => {
    expect(lateBackItems('t', { schoolId: SCHOOL, leaveId: 'l1', expectedReturn: soon(1) }).map((i) => i.entityKey.includes('late-back:l1:'))).toEqual([true, true]);
  });
});
