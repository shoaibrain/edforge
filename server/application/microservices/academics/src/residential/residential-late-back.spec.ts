import { ResidentialLateBackHandler, lateBackItems } from './residential-late-back';
import { CollectorKeys } from '../collectors/collectors.service';
import { SCHOOL, S1, ROOM_A, build, code, ctx, flags, setUp } from './residential.test-kit';

const COLLECTOR = 'dddddddd-0000-4000-8000-000000000001';
const soon = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const on = () => flags({ acadResidential: 'on', acadResidentialLateBack: 'on', acadCollectors: 'on', acadSystemMessages: 'on' });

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

  it('checks a name typed at the exit even when the pass names a listed collector', async () => {
    const t = await rig();
    t.ddb.rows.set(CollectorKeys.neverHandTo(SCHOOL, S1, 'n1'), { tenantId: 't', entityKey: CollectorKeys.neverHandTo(SCHOOL, S1, 'n1'), name: 'Victor Hale', isActive: true });
    t.collectors.listCollectorsForRiders.mockResolvedValue({ [S1]: { items: [{ collectorId: COLLECTOR, name: 'Sam Carter' }] } });
    const made = await t.pass({ collectorId: COLLECTOR });
    await t.leaves.decide(SCHOOL, made.leaveId, { decision: 'approve' }, ctx);
    for (const extra of [{}, { collectorId: COLLECTOR }]) {
      expect(await code(t.leaves.markOut(SCHOOL, made.leaveId, { collectedBy: 'Victor Hale', ...extra }, ctx))).toBe('RESIDENTIAL_COLLECTOR_BLOCKED');
    }
    expect(await code(t.leaves.markOut(SCHOOL, made.leaveId, { collectedBy: 'An uncle' }, ctx))).toBe('COLLECTOR_NOT_ON_LIST');
    expect(await t.leaves.markOut(SCHOOL, made.leaveId, {}, ctx)).toMatchObject({ status: 'out', collectedBy: 'Sam Carter' });
  });

  it('drops the collector on the pass when someone else is named with the switch off', async () => {
    const t = await rig();
    t.collectors.listCollectorsForRiders.mockResolvedValue({ [S1]: { items: [{ collectorId: COLLECTOR, name: 'Sam Carter' }] } });
    const made = await t.pass({ collectorId: COLLECTOR });
    await t.leaves.decide(SCHOOL, made.leaveId, { decision: 'approve' }, ctx);
    flags({ acadResidential: 'on' });
    const out = await t.leaves.markOut(SCHOOL, made.leaveId, { collectedBy: 'Dennis Greene' }, ctx);
    expect(out.collectedBy).toBe('Dennis Greene');
    expect(out.collectorId).toBeUndefined();
  });

  it('leaves free text alone while the switch is off', async () => {
    flags({ acadResidential: 'on' });
    const t = await rig();
    expect(await t.pass({ collectedBy: 'An uncle' })).toMatchObject({ collectedBy: 'An uncle' });
  });
});

describe('not back from a pass', () => {
  beforeEach(on);

  async function out(admins: () => Promise<string[]> = async () => []) {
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
      { getSystemClient: () => ({}) as never, getItem: t.ddb.getItem, updateItem: t.ddb.updateItem } as never, messages, () => new Date(at), admins,
    );
    const run = (stage: string, at: string) => handler(at).handle(items().find((r) => r.payload.stage === stage));
    const safe = () => handler(soon(4)).backSafe([...t.ddb.rows.values()].find((r) => r.kind === 'RESIDENTIAL_BACK_SAFE'));
    const told = () => messages.send.mock.calls.map((c) => c[1]);
    return { ...t, made, items, run, safe, told, messages, residenceKey };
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

  it('tells the admins with the wardens, and the wardens still when the admins cannot be read', async () => {
    const t = await out(async () => ['user:admin']);
    await t.run('warden', soon(2.1));
    expect(t.told()[0].recipients).toEqual(['staff:w1', 'user:admin']);
    const unread = await out(async () => { throw new Error('denied'); });
    expect(await unread.run('warden', soon(2.1))).toBe('told');
    expect(unread.told()[0].recipients).toEqual(['staff:w1']);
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

  it('tells nobody and stamps nothing while messages are off, or its own switch is', async () => {
    const t = await out();
    const key = `RES_LEAVE#${SCHOOL}#${t.made.leaveId}`;
    for (const off of [{ acadResidential: 'on', acadResidentialLateBack: 'on' }, { acadResidential: 'on', acadSystemMessages: 'on' }]) {
      flags(off);
      expect(await t.run('warden', soon(2.1))).toBe('skipped');
    }
    expect(t.messages.send).not.toHaveBeenCalled();
    expect(t.ddb.rows.get(key)).not.toHaveProperty('lateNoticeAt');
  });

  it('keys each stage apart, and leaves a failed stamp to be retried', async () => {
    const t = await out();
    await t.run('warden', soon(2.1));
    await t.run('family', soon(3.5));
    expect(new Set(t.told().map((m) => m.dedupeKey)).size).toBe(2);
    const again = await out();
    again.ddb.updateItem.mockRejectedValueOnce(new Error('throttled'));
    await expect(again.run('warden', soon(2.1))).rejects.toThrow('throttled');
    expect(again.messages.send).not.toHaveBeenCalled();
  });

  it('says back safely to whoever was told, not to whoever keeps the residence now', async () => {
    const t = await out();
    await t.run('warden', soon(2.1));
    t.ddb.rows.set(t.residenceKey, { ...t.ddb.rows.get(t.residenceKey), wardenStaffIds: ['w2'] });
    await t.leaves.markReturned(SCHOOL, t.made.leaveId, {}, ctx);
    await t.safe();
    expect(t.told()[1].recipients).toEqual(['staff:w1']);
    expect(t.told()[1].safetyAlert).toBe(true);
  });

  it('reaches a guardian who alone was told, and not one restricted since', async () => {
    const t = await out();
    await t.run('family', soon(3.5));
    await t.leaves.markReturned(SCHOOL, t.made.leaveId, {}, ctx);
    await t.safe();
    expect(t.told()[1].recipients).toEqual(['guardian:g1']);
    const key = `STUDENT#${S1}`;
    t.ddb.rows.set(key, { ...t.ddb.rows.get(key), guardians: [{ userId: 'g1', contactRestricted: true }] });
    expect(await t.safe()).toBe('skipped');
  });

  it('refuses an extension read before another change to the pass', async () => {
    const t = await out();
    const key = `RES_LEAVE#${SCHOOL}#${t.made.leaveId}`;
    const realGet = t.ddb.getItem.getMockImplementation()!;
    t.ddb.getItem.mockImplementation(async (c: unknown, tenant: string, k: string) => (k === key ? { ...(await realGet(c, tenant, k)), updatedAt: 'old' } : realGet(c, tenant, k)));
    expect(await code(t.leaves.extend(SCHOOL, t.made.leaveId, { expectedReturn: soon(8) }, ctx))).not.toBe('ok');
    expect(t.items()).toHaveLength(2);
  });

  it('reaches the family of a boarder whose own school is another', async () => {
    const t = await out();
    const key = `STUDENT#${S1}`;
    t.ddb.rows.set(key, { ...t.ddb.rows.get(key), primarySchoolId: 'another-school', currentSchoolId: 'another-school' });
    await t.run('family', soon(3.5));
    expect(t.told()[0].recipients).toEqual(['guardian:g1']);
  });

  it('leaves out a login that also has a restricted entry', async () => {
    const t = await out();
    const key = `STUDENT#${S1}`;
    t.ddb.rows.set(key, { ...t.ddb.rows.get(key), guardians: [{ userId: 'g1' }, { userId: 'g1', contactRestricted: true }] });
    expect(await t.run('family', soon(3.5))).toBe('skipped');
  });

  it('adds to those already told, so an earlier one still hears the all-clear', async () => {
    const t = await out();
    await t.run('warden', soon(2.1));
    const key = [...t.ddb.rows.keys()].find((k) => k.startsWith('RES_LEAVE#'))!;
    const first = t.ddb.rows.get(key)!.lateNoticeTo as string[];
    t.ddb.rows.set(key, { ...t.ddb.rows.get(key), lateNoticeTo: ['staff:earlier'] });
    await t.run('warden', soon(2.2));
    expect(t.ddb.rows.get(key)!.lateNoticeTo).toEqual(['staff:earlier', ...first]);
  });

  it('stamps only while the pass is still out and due when the check expected', async () => {
    const t = await out();
    await t.run('warden', soon(2.1));
    const call = t.ddb.updateItem.mock.calls.at(-1)!;
    expect(call[5]).toBe('#s = :out AND expectedReturn = :due');
    expect(call[4]).toHaveProperty(':due');
  });

  it('keys each check to its pass, stage and return', () => {
    expect(lateBackItems('t', { schoolId: SCHOOL, leaveId: 'l1', expectedReturn: soon(1) }).map((i) => i.entityKey.includes('late-back:l1:'))).toEqual([true, true]);
  });
});
