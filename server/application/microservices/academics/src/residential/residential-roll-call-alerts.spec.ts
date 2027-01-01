/**
 * #1947 — a roll call that marks a boarder absent with no leave tells the
 * residence's wardens: inbox rows and a messaging fan-out in the sheet's
 * transaction, once per newly absent boarder; the principal, vice principal and
 * admins are told by the worker. Behind `acadRollCallAlerts`.
 */
import { createECDH } from 'crypto';
import { saveRollCallSchema, updateResidenceSchema } from '@aibrains/shared-types';
import { localIsoDate } from '@app/common-utils';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { MESSAGE_FANOUT, MessagingQueue, chunksOf, processDeliveryChunk } from '../messaging/delivery/message-delivery';
import { SystemInboxAdapter } from '../messaging/system/system-messages.service';
import { PushAdapter } from '../messaging/push/push-adapter';
import { generateVapidKeyPair } from '../messaging/push/web-push';
import { endpointHash } from '../messaging/prefs/message-prefs.service';
import { RESIDENTIAL_ABSENT_LEADERS, ResidentialAbsentLeadersHandler } from './residential-absence-alert';
import { ResidentialRollCallService } from './residential-roll-call.service';
import { ROOM_A, ROOM_B, S1, S2, SCHOOL, build, ctx, flags, setUp } from './residential.test-kit';

const TZ = 'Asia/Kathmandu';
const W1 = 'dddddddd-0000-4000-8000-000000000001';
const W2 = 'dddddddd-0000-4000-8000-000000000002';
const PRINCIPAL = 'dddddddd-0000-4000-8000-000000000003';
const DEPUTY = 'dddddddd-0000-4000-8000-000000000004';
const ADMIN = 'dddddddd-0000-4000-8000-000000000005';
const ACCOUNT = 'dddddddd-0000-4000-8000-000000000008';
const TEACHER = 'dddddddd-0000-4000-8000-000000000006';
const ELSEWHERE = 'dddddddd-0000-4000-8000-000000000007';

afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.restoreAllMocks(); });

async function night(extra: Record<string, string> = { acadRollCallAlerts: 'on' }, wardens = [W1, W2]) {
  flags({ acadResidential: 'on', acadRollCall: 'on', ...extra });
  const dispatch = jest.spyOn(MessagingQueue.prototype, 'dispatch').mockResolvedValue(undefined);
  const t = build();
  const rc = new ResidentialRollCallService(t.ddb, { getTenantTimezone: jest.fn().mockResolvedValue(TZ) } as any, t.audit, t.svc);
  const residenceId = await setUp(t.svc);
  if (wardens.length) await t.svc.updateResidence(SCHOOL, residenceId, updateResidenceSchema.parse({ wardenStaffIds: wardens }), ctx);
  await t.svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_A, bed: 'A', startDate: '2026-04-01' }, ctx);
  await t.svc.start(SCHOOL, { studentId: S2, residenceId, roomId: ROOM_B, bed: 'A', startDate: '2026-04-01' }, ctx);
  const rows = () => [...t.ddb.rows.values()] as any[];
  return { ...t, rc, residenceId, today: localIsoDate(TZ), dispatch, rows };
}

const save = (marks: Array<{ studentId: string; mark: string }>, version: number) => saveRollCallSchema.parse({ version, marks });

describe('roll-call absence alerts', () => {
  it('a newly absent boarder lands in each warden inbox with one fan-out, in the sheet transaction', async () => {
    const t = await night();
    await t.rc.save(SCHOOL, t.residenceId, t.today, 'night', save([{ studentId: S1, mark: 'absent' }, { studentId: S2, mark: 'present' }], 0), ctx);
    const inbox = t.rows().filter((r) => r.entityType === 'MESSAGE_INBOX');
    expect(inbox.map((r) => r.staffId).sort()).toEqual([W1, W2]);
    expect(inbox[0]).toMatchObject({ schoolId: SCHOOL, sectionIds: [], subject: 'Absent at night roll call: Girls Hostel' });
    expect(inbox[0].body).toContain('1 boarder marked absent');
    const fanouts = t.rows().filter((r) => r.kind === MESSAGE_FANOUT);
    expect(fanouts).toHaveLength(1);
    expect(fanouts[0].payload).toMatchObject({ schoolId: SCHOOL, recipients: [`staff:${W1}`, `staff:${W2}`], channels: ['push'] });
    expect(fanouts[0].payload.sendRef).toBe(`send:${inbox[0].sendId}`);
    expect(t.dispatch).toHaveBeenCalledTimes(2);
    expect(t.events.at(-1)).toMatchObject({ action: 'RESIDENTIAL_ROLL_CALL_SAVED', after: { newlyAbsent: 1, wardensTold: 2 } });
  });

  it('saving the same absence again tells nobody twice; a second absentee is a new alert', async () => {
    const t = await night();
    await t.rc.save(SCHOOL, t.residenceId, t.today, 'night', save([{ studentId: S1, mark: 'absent' }], 0), ctx);
    await t.rc.save(SCHOOL, t.residenceId, t.today, 'night', save([{ studentId: S1, mark: 'absent' }], 1), ctx);
    expect(t.rows().filter((r) => r.entityType === 'MESSAGE_INBOX')).toHaveLength(2);
    await t.rc.save(SCHOOL, t.residenceId, t.today, 'night', save([{ studentId: S2, mark: 'absent' }], 2), ctx);
    expect(t.rows().filter((r) => r.entityType === 'MESSAGE_INBOX')).toHaveLength(4);
    expect(t.rows().filter((r) => r.kind === MESSAGE_FANOUT)).toHaveLength(2);
  });

  it('no alert with the flag off, with no wardens, or for a boarder whose leave covers the night', async () => {
    const off = await night({});
    await off.rc.save(SCHOOL, off.residenceId, off.today, 'night', save([{ studentId: S1, mark: 'absent' }], 0), ctx);
    expect(off.rows().filter((r) => r.entityType === 'MESSAGE_INBOX')).toHaveLength(0);
    expect(off.dispatch).not.toHaveBeenCalled();

    const none = await night(undefined, []);
    await none.rc.save(SCHOOL, none.residenceId, none.today, 'night', save([{ studentId: S1, mark: 'absent' }], 0), ctx);
    expect(none.rows().filter((r) => r.entityType === 'MESSAGE_INBOX')).toHaveLength(0);
    expect(none.rows().filter((r) => r.kind === RESIDENTIAL_ABSENT_LEADERS)).toHaveLength(1);

    const away = await night();
    const now = Date.now();
    const leave = await away.leaves.create(SCHOOL, { studentId: S1, expectedOut: new Date(now - 3_600_000).toISOString(), expectedReturn: new Date(now + 3 * 86_400_000).toISOString(), reason: 'home' }, ctx);
    await away.leaves.decide(SCHOOL, leave.leaveId, { decision: 'approve' }, ctx);
    await away.leaves.markOut(SCHOOL, leave.leaveId, {}, ctx);
    await away.rc.save(SCHOOL, away.residenceId, away.today, 'night', save([{ studentId: S1, mark: 'absent' }], 0), ctx);
    expect(away.rows().filter((r) => r.entityType === 'MESSAGE_INBOX')).toHaveLength(0);
  });
});

/** The worker's side of the table: delivery markers, and identity's staff and user rows. */
function worker(t: Awaited<ReturnType<typeof night>>) {
  const staff = (staffId: string, role: string, school = SCHOOL) => ({ staffId, role, employmentStatus: 'active', primarySchoolId: school });
  t.ddb.getSystemClient = () => ({
    send: async (cmd: any) => {
      const input = cmd.input ?? cmd.params;
      const { Item, Key, ExpressionAttributeValues } = input;
      if (Item?.entityType === 'SYS_INBOX') t.ddb.rows.set(Item.entityKey, Item);
      else if (Item) {
        await t.ddb.transactWrite({}, [{ Put: input }]).catch(() => { throw Object.assign(new Error('taken'), { name: 'ConditionalCheckFailedException' }); });
      }
      else t.ddb.rows.set(Key.entityKey, { ...t.ddb.rows.get(Key.entityKey), outcomes: ExpressionAttributeValues[':o'] });
      return {};
    },
  });
  t.ddb.getClientForJob = async () => ({
    send: async (cmd: any) => ({
      Items: (cmd.input ?? cmd.params).ExpressionAttributeValues[':p'] === 'STAFF#'
        ? [staff(PRINCIPAL, 'principal'), staff(DEPUTY, 'vice_principal'), staff(TEACHER, 'teacher'), staff(ELSEWHERE, 'principal', 'another-school'), staff(W1, 'principal')]
        : [{ userId: 'u-admin', staffId: ADMIN }, { userId: ACCOUNT }],
    }),
  });
  const pushed: string[] = [];
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  const subscribe = (staffId: string) => {
    const party = staffId === ACCOUNT ? `user:${staffId}` : `staff:${staffId}`;
    const endpoint = `https://fcm.googleapis.com/fcm/send/${staffId}`;
    const entityKey = EntityKeyBuilder.pushSubscription(party, endpointHash(endpoint));
    t.ddb.rows.set(entityKey, { tenantId: 't', entityKey, entityType: 'PUSH_SUB', party, endpoint, p256dh: ua.getPublicKey().toString('base64url'), auth: 'a'.repeat(22) });
  };
  const keys = generateVapidKeyPair();
  const push = new PushAdapter(t.ddb, { get: async () => keys }, async (url) => { pushed.push(url.split('/').pop()!); return { status: 201 }; });
  const inApp = new SystemInboxAdapter(t.ddb);
  const deliver = async () => {
    for (const item of t.rows().filter((r) => r.kind === MESSAGE_FANOUT)) {
      for (const chunk of chunksOf('t', item.payload)) await processDeliveryChunk(t.ddb, chunk, { push, in_app: inApp });
    }
  };
  const tellLeaders = async () => {
    const handler = new ResidentialAbsentLeadersHandler(t.ddb, { dispatch: jest.fn() });
    const out = [];
    for (const item of t.rows().filter((r) => r.kind === RESIDENTIAL_ABSENT_LEADERS)) out.push(await handler.handle(item));
    return out;
  };
  return { pushed, subscribe, deliver, tellLeaders };
}

describe('roll-call absence alerts reach a device', () => {
  it('wardens, principal, vice principal and admins (with a staff record or not) each get a push and an inbox row, once', async () => {
    const t = await night();
    const w = worker(t);
    [W1, W2, PRINCIPAL, DEPUTY, ADMIN, ACCOUNT, TEACHER, ELSEWHERE].forEach(w.subscribe);
    t.ddb.rows.set(EntityKeyBuilder.messagePrefs(`staff:${PRINCIPAL}`), { entityKey: EntityKeyBuilder.messagePrefs(`staff:${PRINCIPAL}`), mutedCategories: ['attendance'], quietHours: { from: '00:00', to: '23:59' }, timeZone: TZ });
    await t.rc.save(SCHOOL, t.residenceId, t.today, 'night', save([{ studentId: S1, mark: 'absent' }], 0), ctx);
    expect(t.dispatch).toHaveBeenCalledTimes(2);
    expect(await w.tellLeaders()).toEqual(['told']);
    expect(await w.tellLeaders()).toEqual(['skipped']);
    await w.deliver();
    expect(w.pushed.sort()).toEqual([W1, W2, PRINCIPAL, DEPUTY, ADMIN, ACCOUNT].sort());
    expect(t.rows().filter((r) => r.entityType === 'SYS_INBOX').map((r) => r.party)).toEqual([`user:${ACCOUNT}`]);
    expect(t.rows().filter((r) => r.entityType === 'MESSAGE_INBOX').map((r) => r.staffId).sort()).toEqual([W1, W2, PRINCIPAL, DEPUTY, ADMIN].sort());
    await w.deliver();
    expect(w.pushed).toHaveLength(6);
  });

  it('a residence with no warden still reaches the leaders', async () => {
    const t = await night(undefined, []);
    const w = worker(t);
    [W1, PRINCIPAL].forEach(w.subscribe);
    await t.rc.save(SCHOOL, t.residenceId, t.today, 'night', save([{ studentId: S1, mark: 'absent' }], 0), ctx);
    await w.tellLeaders();
    await w.deliver();
    expect(w.pushed.sort()).toEqual([W1, PRINCIPAL].sort());
  });
});
