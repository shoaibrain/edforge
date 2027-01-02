import { AcademicsOutbox } from '../common/services/academics-outbox';
import { raiseMissingSchema } from '@aibrains/shared-types';
import { MissingService } from './missing.service';
import { MissingKeys, MissingLadderHandler, missingClosedItem, missingStepItems, type MissingCaseRow } from './missing-ladder';
import { BusKeys } from './bus-tracking-rules';
import { TransportKeys } from './transport-rules';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const ROUTE = 'bbbbbbbb-0000-4000-8000-000000000001';
const STUDENT = 'dddddddd-0000-4000-8000-000000000001';
const TRIP = '99999999-0000-4000-8000-000000000001';
const NOW = '2027-01-05T10:02:00.000Z';
const ctx = { tenantId: 't', userId: 'office-user', jwtToken: 'j', role: 'User', email: '' } as any;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);

beforeEach(() => {
  jest.useFakeTimers({ now: new Date(NOW), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadTransport: 'on', acadTransportMissing: 'on', acadSystemMessages: 'on' } });
});
afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.useRealTimers(); });

const staff = (staffId: string, role: string, over: object = {}) => ({ staffId, role, employmentStatus: 'active', primarySchoolId: SCHOOL, ...over });

function rig(opts: { manage?: boolean; staffRole?: string; leader?: string; boarded?: boolean; admins?: () => Promise<string[]> } = {}) {
  const rows: Record<string, any> = {
    [`STUDENT#${STUDENT}`]: { studentId: STUDENT, firstName: 'Elena', currentSchoolId: SCHOOL, guardians: [{ userId: 'mum' }, { userId: 'barred', contactRestricted: true }] },
    [BusKeys.ride(SCHOOL, TRIP, STUDENT)]: { routeId: ROUTE, tripId: TRIP, direction: 'to_school', ...(opts.boarded !== false && { boardedAt: NOW }) },
    [TransportKeys.route(SCHOOL, ROUTE)]: { driverStaffId: 'driver', aideStaffId: 'aide' },
  };
  const failed = (name: string, index = 0) => Object.assign(new Error(name), { name, CancellationReasons: Array.from({ length: index + 1 }, (_, i) => ({ Code: i === index ? 'ConditionalCheckFailed' : 'None' })) });
  const outbox: any[] = [];
  const ddb: any = {
    getClient: jest.fn(async () => ({})), getSystemClient: jest.fn(() => ({})), getTableName: () => 'academics',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: Object.values(rows).filter((r: any) => r.entityKey?.startsWith(prefix)) })),
    updateItem: jest.fn(async (_c: unknown, _t: string, key: string, expression: string, values: any) => {
      if (rows[key].status !== 'open') throw failed('ConditionalCheckFailedException');
      const field = expression.split(' ')[1];
      rows[key] = { ...rows[key], [field]: values[':at'], [field.replace('At', 'To')]: values[':to'], updatedAt: values[':at'] };
    }),
  };
  const audit: any = { commit: jest.fn(async (_c: unknown, _x: unknown, items: any[]) => {
    const marker = rows[items[0].Put?.Item.entityKey];
    if (items[0].Put?.Item.entityType === 'TRANSPORT_MISSING_OPEN' && marker && marker.openCaseId !== '') throw failed('TransactionCanceledException');
    for (const item of items) {
      if (item.Put?.Item.entityType === 'ACADEMICS_OUTBOX' || item.Put?.Item.kind) outbox.push(item.Put.Item);
      else if (item.Put) rows[item.Put.Item.entityKey] = item.Put.Item;
      else if (item.Update) rows[item.Update.Key.entityKey] = { ...rows[item.Update.Key.entityKey], openCaseId: '' };
    }
    return 'committed';
  }) };
  const identity: any = {
    checkPermission: jest.fn(async (_u: string, _r: string, action: string) => ({ allowed: action === 'manage' ? opts.manage !== false : true })),
    getOwnStaffId: jest.fn(async () => ({ staffId: 'me', failed: false })),
    getStaffIfExists: jest.fn(async () => staff('me', opts.staffRole ?? 'teacher')),
    getTenantTimezone: jest.fn(async () => 'UTC'),
  };
  const scope: any = { resolveScope: jest.fn(async () => ({ type: opts.leader ? 'school' : 'section', role: opts.leader ?? 'Teacher' })) };
  const send = jest.fn(async (..._a: any[]) => ({ status: 'queued' }));
  const roles = async () => [staff('office', 'admin_staff'), staff('head', 'principal'), staff('gone', 'principal', { employmentStatus: 'terminated' }), staff('elsewhere', 'principal', { primarySchoolId: 'other' })] as never;
  const service = new MissingService(ddb, audit, identity, scope);
  const handler = new MissingLadderHandler(ddb, { send } as never, () => new Date(), roles, opts.admins ?? (async () => []));
  const raise = () => service.raise({ schoolId: SCHOOL, studentId: STUDENT, tripId: TRIP }, ctx);
  const step = async (row: any, name: string) => handler.step(missingStepItems('t', row).find((i) => i.payload.step === name)! as never);
  const told = () => send.mock.calls.map((c: any[]) => c[1].recipients);
  return { rows, service, handler, raise, step, told, send, outbox, roles, audit };
}
const stored = (t: ReturnType<typeof rig>, caseId: string) => t.rows[MissingKeys.one(SCHOOL, caseId)] as MissingCaseRow;

describe('#2434 Missing case', () => {
  it('raises for a child who boarded, with the ladder and one item a step', async () => {
    const t = rig();
    const made = await t.raise();
    expect(made.steps.map((s) => [s.who, (Date.parse(s.dueAt) - Date.parse(NOW)) / 60_000])).toEqual([['crew', 0], ['office', 5], ['principal', 10], ['family', 20]]);
    expect(stored(t, made.caseId).crewStaffIds).toEqual(['driver', 'aide']);
    expect(t.outbox).toHaveLength(4);
  });

  it('refuses a child who never boarded, and a second open case', async () => {
    expect(await code(rig({ boarded: false }).raise())).toBe('TRANSPORT_MISSING_NOT_ABOARD');
    const t = rig();
    await t.raise();
    expect(await code(t.raise())).toBe('TRANSPORT_MISSING_ALREADY_OPEN');
  });

  it('is raised and closed by the office only; leaders also read', async () => {
    expect(await code(rig({ manage: false }).raise())).toBe('TRANSPORT_MISSING_NOT_ALLOWED');
    expect(await code(rig({ manage: false, staffRole: 'admin_staff' }).raise())).toBe('ok');
    expect(await code(rig({ manage: false }).service.list(SCHOOL, 'open', ctx))).toBe('TRANSPORT_MISSING_NOT_ALLOWED');
    expect(await code(rig({ manage: false, leader: 'Principal' }).service.list(SCHOOL, 'open', ctx))).toBe('ok');
    expect(await code(rig({ manage: false, leader: 'Principal' }).raise())).toBe('TRANSPORT_MISSING_NOT_ALLOWED');
  });

  it('tells the admins with the principal, and the principal still when the admins cannot be read', async () => {
    for (const [admins, expected] of [
      [async () => ['user:admin', 'staff:head'], ['staff:head', 'user:admin']],
      [async () => { throw new Error('denied'); }, ['staff:head']],
    ] as const) {
      const t = rig({ admins });
      const row = stored(t, (await t.raise()).caseId);
      jest.advanceTimersByTime(20 * 60_000);
      expect(await t.step(row, 'principal')).toBe('told');
      expect(t.told()).toEqual([expected]);
    }
  });

  it('tells the crew, the office, the principal and then the unrestricted family, not before time', async () => {
    const t = rig();
    const row = stored(t, (await t.raise()).caseId);
    await t.step(row, 'crew');
    await expect(t.step(row, 'family')).rejects.toThrow('not yet');
    jest.advanceTimersByTime(20 * 60_000);
    for (const name of ['office', 'principal', 'family']) await t.step(row, name);
    expect(t.told()).toEqual([['staff:driver', 'staff:aide'], ['staff:office'], ['staff:head'], ['guardian:mum']]);
    expect(t.send.mock.calls[0][1]).toMatchObject({ safetyAlert: true, timeCritical: true, channels: ['in_app', 'push'] });
    expect((await t.service.list(SCHOOL, 'open', ctx)).items[0].steps.every((s) => s.notifiedAt)).toBe(true);
  });

  it('sends the crew step at once, and the word at the close', async () => {
    const dispatch = jest.spyOn(AcademicsOutbox.prototype, 'dispatch').mockResolvedValue(undefined as never);
    const t = rig();
    const { caseId } = await t.raise();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][0]).toMatchObject({ payload: { step: 'crew' } });
    await t.service.close(caseId, { schoolId: SCHOOL, outcome: 'found' }, ctx);
    expect(dispatch).toHaveBeenCalledTimes(2);
    dispatch.mockRestore();
  });

  it('stops at the close, and tells only those who were alerted', async () => {
    const t = rig();
    const row = stored(t, (await t.raise()).caseId);
    await t.step(row, 'crew');
    await t.service.close(row.caseId, { schoolId: SCHOOL, outcome: 'found' }, ctx);
    jest.advanceTimersByTime(20 * 60_000);
    expect(await t.step(row, 'family')).toBe('skipped');
    await t.handler.closed(missingClosedItem('t', { schoolId: SCHOOL, caseId: row.caseId }) as never);
    expect(t.told()).toEqual([['staff:driver', 'staff:aide'], ['staff:driver', 'staff:aide']]);
    expect(await code(t.service.close(row.caseId, { schoolId: SCHOOL, outcome: 'found' }, ctx))).toBe('TRANSPORT_MISSING_CLOSED');
    expect(await code(t.raise())).toBe('ok');
  });

  it('stamps nothing while messages are off', async () => {
    const t = rig();
    const row = stored(t, (await t.raise()).caseId);
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadTransport: 'on', acadTransportMissing: 'on' } });
    expect(await t.step(row, 'crew')).toBe('skipped');
    expect(t.send).not.toHaveBeenCalled();
    expect(stored(t, row.caseId)).not.toHaveProperty('crewNotifiedAt');
  });

  it('tells a restricted guardian nothing at the close either', async () => {
    const t = rig();
    const row = stored(t, (await t.raise()).caseId);
    jest.advanceTimersByTime(20 * 60_000);
    await t.step(row, 'family');
    await t.service.close(row.caseId, { schoolId: SCHOOL, outcome: 'found' }, ctx);
    t.rows[`STUDENT#${STUDENT}`] = { ...t.rows[`STUDENT#${STUDENT}`], guardians: [{ userId: 'mum', contactRestricted: true }] };
    expect(await t.handler.closed(missingClosedItem('t', { schoolId: SCHOOL, caseId: row.caseId }) as never)).toBe('skipped');
  });

  it('alerts the family of a rider whose own school is not the route\'s', async () => {
    const t = rig();
    Object.assign(t.rows[`STUDENT#${STUDENT}`], { primarySchoolId: 'another-school', currentSchoolId: 'another-school' });
    const row = stored(t, (await t.raise()).caseId);
    jest.advanceTimersByTime(20 * 60_000);
    await t.step(row, 'family');
    expect(t.told()).toEqual([['guardian:mum']]);
  });

  it('alerts that day\'s stand-in driver, and the driver of a trip still running', async () => {
    const t = rig();
    t.rows[`TRANSPORT_STANDIN#${SCHOOL}#${ROUTE}#2027-01-05#to_school`] = { driverStaffId: 'cover', vehicleId: 'v2' };
    expect(stored(t, (await t.raise()).caseId).crewStaffIds).toEqual(['cover', 'aide']);
    const running = rig();
    running.rows[BusKeys.live(SCHOOL, ROUTE)] = { tripId: TRIP, driverStaffId: 'at-the-wheel' };
    expect(stored(running, (await running.raise()).caseId).crewStaffIds).toEqual(['at-the-wheel', 'aide']);
  });

  it('refuses an old trip, and guards a close and a second raise by condition', async () => {
    const old = rig();
    old.rows[BusKeys.ride(SCHOOL, TRIP, STUDENT)].boardedAt = '2027-01-03T08:00:00.000Z';
    expect(await code(old.raise())).toBe('TRANSPORT_MISSING_TRIP_TOO_OLD');
    const t = rig();
    const made = await t.raise();
    expect(t.audit.commit.mock.calls[0][2][0].Put.ConditionExpression).toBe('attribute_not_exists(entityKey) OR openCaseId = :none');
    await t.service.close(made.caseId, { schoolId: SCHOOL, outcome: 'found' }, ctx);
    expect(t.audit.commit.mock.calls[1][2][0].Put.ConditionExpression).toBe('#s = :open AND updatedAt = :read');
  });

  it('leaves out a login that also has a restricted entry', async () => {
    const t = rig();
    t.rows[`STUDENT#${STUDENT}`].guardians = [{ userId: 'mum' }, { userId: 'mum', contactRestricted: true }];
    const row = stored(t, (await t.raise()).caseId);
    jest.advanceTimersByTime(20 * 60_000);
    expect(await t.step(row, 'family')).toBe('skipped');
  });

  it('is off until the school turns it on', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadTransport: 'on' } });
    expect(await code(rig().raise())).toBe('TRANSPORT_MISSING_DISABLED');
    expect(raiseMissingSchema.safeParse({ schoolId: SCHOOL, studentId: STUDENT, tripId: TRIP, extra: 1 }).success).toBe(false);
  });
});
