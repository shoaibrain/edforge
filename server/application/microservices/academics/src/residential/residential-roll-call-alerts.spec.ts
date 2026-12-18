/**
 * #1947 — a roll call that marks a boarder absent with no leave tells the
 * residence's wardens: inbox rows and a messaging fan-out in the sheet's
 * transaction, once per newly absent boarder. Behind `acadRollCallAlerts`.
 */
import { saveRollCallSchema, updateResidenceSchema } from '@aibrains/shared-types';
import { localIsoDate } from '@app/common-utils';
import { MESSAGE_FANOUT, MessagingQueue } from '../messaging/delivery/message-delivery';
import { ResidentialRollCallService } from './residential-roll-call.service';
import { ROOM_A, ROOM_B, S1, S2, SCHOOL, build, ctx, flags, setUp } from './residential.test-kit';

const TZ = 'Asia/Kathmandu';
const W1 = 'dddddddd-0000-4000-8000-000000000001';
const W2 = 'dddddddd-0000-4000-8000-000000000002';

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
    expect(t.dispatch).toHaveBeenCalledTimes(1);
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

    const away = await night();
    const now = Date.now();
    const leave = await away.leaves.create(SCHOOL, { studentId: S1, expectedOut: new Date(now - 3_600_000).toISOString(), expectedReturn: new Date(now + 3 * 86_400_000).toISOString(), reason: 'home' }, ctx);
    await away.leaves.decide(SCHOOL, leave.leaveId, { decision: 'approve' }, ctx);
    await away.leaves.markOut(SCHOOL, leave.leaveId, {}, ctx);
    await away.rc.save(SCHOOL, away.residenceId, away.today, 'night', save([{ studentId: S1, mark: 'absent' }], 0), ctx);
    expect(away.rows().filter((r) => r.entityType === 'MESSAGE_INBOX')).toHaveLength(0);
  });
});
