/**
 * #2420 — remind a teacher whose attendance register is missing:
 * POST /academics/approvals/nudges?schoolId= with reason attendance_not_taken.
 */
import { Logger } from '@nestjs/common';
import { approvalNudgeRequestSchema } from '@aibrains/shared-types';
import { ApprovalsNudgesService, NUDGE_SOURCE } from './approvals-nudges.service';
import { ApprovalsController } from './approvals.controller';

const T = 'tenant-1';
const S = 'school-1';
const DAY = '2026-12-21';
const ctx = () => ({ tenantId: T, userId: 'u-1', jwtToken: 'jwt', role: 'TenantUser' }) as never;
const body = (over: Record<string, unknown> = {}) => ({ schoolId: S, reason: 'attendance_not_taken' as const, date: DAY, sectionIds: ['A'], ...over });
const owed = (sectionId: string, over: Record<string, unknown> = {}) => ({ sectionId, status: 'owed', classroom: `7${sectionId} · Science`, teacherId: `t-${sectionId}`, isToday: false, ...over });

function make(opts: { scope?: string; role?: string; targets?: unknown[]; status?: string; withAttendance?: boolean } = {}) {
  const client = { c: 1 };
  const ddb = { getClient: jest.fn().mockResolvedValue(client) };
  const scope = { type: opts.scope ?? 'school', role: opts.role ?? 'Principal', schoolId: S };
  const dataScope = { resolveScope: jest.fn().mockResolvedValue(scope) };
  const identity = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
  const audit = { commit: jest.fn().mockResolvedValue('committed') };
  const marks = { marksLeft: jest.fn() };
  const messages = { send: jest.fn(async () => ({ status: opts.status ?? 'queued', sendId: 'send-1', recipients: 1 })) };
  const attendance = { registersToRemind: jest.fn().mockResolvedValue(opts.targets ?? [owed('A')]) };
  const svc = new ApprovalsNudgesService(
    ddb as never, dataScope as never, identity as never, audit as never, marks as never, messages as never,
    opts.withAttendance === false ? undefined : (attendance as never),
  );
  return { svc, dataScope, audit, marks, messages, attendance, client, scope };
}

const flags = (f: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: f }); };

describe('ApprovalsNudgesService.nudgeAttendance (#2420)', () => {
  beforeEach(() => { flags({ acadApprovalsInbox: 'on', acadAttendanceNudge: 'on' }); jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {}); });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.restoreAllMocks(); });

  it('switch off (the default): 404 ATTENDANCE_NUDGE_DISABLED before any read or send', async () => {
    flags({ acadApprovalsInbox: 'on' });
    const { svc, dataScope, attendance, messages } = make();
    await expect(svc.nudgeAttendance(body(), ctx())).rejects.toMatchObject({ status: 404, response: { code: 'ATTENDANCE_NUDGE_DISABLED', meta: { flag: 'acadAttendanceNudge' } } });
    expect(dataScope.resolveScope).not.toHaveBeenCalled();
    expect(attendance.registersToRemind).not.toHaveBeenCalled();
    expect(messages.send).not.toHaveBeenCalled();
  });

  it('inbox off: 404 APPROVALS_INBOX_DISABLED even with the attendance switch on', async () => {
    flags({ acadAttendanceNudge: 'on' });
    const { svc, messages } = make();
    await expect(svc.nudgeAttendance(body(), ctx())).rejects.toMatchObject({ status: 404, response: { code: 'APPROVALS_INBOX_DISABLED' } });
    expect(messages.send).not.toHaveBeenCalled();
  });

  it.each([
    ['wrong reason', { reason: 'marks_not_entered' }],
    ['no date', { date: undefined }],
    ['a date that is not YYYY-MM-DD', { date: '21/12/2026' }],
    ['no sections', { sectionIds: [] }],
    ['too many sections', { sectionIds: Array.from({ length: 51 }, (_, i) => `s${i}`) }],
  ])('400 NUDGE_INVALID: %s', async (_n, over) => {
    const { svc, dataScope, messages } = make();
    await expect(svc.nudgeAttendance(body(over) as never, ctx())).rejects.toMatchObject({ status: 400, response: { code: 'NUDGE_INVALID' } });
    expect(dataScope.resolveScope).not.toHaveBeenCalled();
    expect(messages.send).not.toHaveBeenCalled();
  });

  it.each([
    ['a teacher (section scope)', { scope: 'section', role: 'Teacher' }],
    ['a counselor', { role: 'Counselor' }],
    ['an accountant', { role: 'Accountant' }],
    ['a nurse', { role: 'Nurse' }],
    ['other staff', { role: 'Staff' }],
    ['a school scope with no role', { role: '' }],
    ['a principal role on a section scope', { scope: 'section', role: 'Principal' }],
  ])('403 NUDGE_LEADER_ONLY for %s, with nothing read or sent', async (_n, o) => {
    const { svc, attendance, messages, audit } = make(o);
    await expect(svc.nudgeAttendance(body(), ctx())).rejects.toMatchObject({ status: 403, response: { code: 'NUDGE_LEADER_ONLY' } });
    expect(attendance.registersToRemind).not.toHaveBeenCalled();
    expect(messages.send).not.toHaveBeenCalled();
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it.each(['TenantAdmin', 'Principal', 'VicePrincipal'])('%s may send', async (role) => {
    const { svc, messages } = make({ role });
    const out = await svc.nudgeAttendance(body(), ctx());
    expect(out.results).toEqual([{ sectionId: 'A', status: 'queued', date: DAY, teacherId: 't-A' }]);
    expect(messages.send).toHaveBeenCalledTimes(1);
  });

  it('sends one in-app reminder to the teacher of the register day and audits it', async () => {
    const { svc, messages, audit, attendance, client, scope } = make();
    await svc.nudgeAttendance(body({ sectionIds: ['A', 'A'] }), ctx());
    expect(attendance.registersToRemind).toHaveBeenCalledWith(S, DAY, ['A'], scope, expect.objectContaining({ tenantId: T }));
    const [, msg] = (messages.send.mock.calls[0] as unknown) as [unknown, Record<string, unknown>];
    expect(msg).toMatchObject({
      schoolId: S, source: NUDGE_SOURCE, category: 'reminder', recipients: ['staff:t-A'], channels: ['in_app'],
      title: 'Attendance to take: 7A · Science', body: `Attendance for 7A · Science on ${DAY} has not been taken yet.`,
      link: '/academics/classrooms/A',
    });
    expect(msg.dedupeKey).toMatch(new RegExp(`^attendance:${DAY}:A:\\d{4}-\\d{2}-\\d{2}$`));
    expect(audit.commit).toHaveBeenCalledWith(client, expect.anything(), [], [expect.objectContaining({
      schoolId: S, action: 'TODAY_NUDGE_SENT', target: { type: 'SystemMessage', id: 'send-1' }, mutationId: 'today-nudge:send-1',
      after: { reason: 'attendance_not_taken', date: DAY, sectionId: 'A', teacherId: 't-A' },
    })]);
  });

  it('says "today" for the school\'s own day', async () => {
    const { svc, messages } = make({ targets: [owed('A', { isToday: true })] });
    await svc.nudgeAttendance(body(), ctx());
    expect(((messages.send.mock.calls[0] as unknown) as [unknown, { body: string }])[1].body).toBe('Attendance for 7A · Science today has not been taken yet.');
  });

  it('passes skipped classrooms through and sends to the owed ones only', async () => {
    const skipped = [
      { sectionId: 'B', status: 'skipped', why: 'already_taken' },
      { sectionId: 'C', status: 'skipped', why: 'not_due' },
      { sectionId: 'D', status: 'skipped', why: 'no_teacher' },
      { sectionId: 'foreign', status: 'skipped', why: 'not_found' },
    ];
    const { svc, messages, audit } = make({ targets: [owed('A'), ...skipped] });
    const out = await svc.nudgeAttendance(body({ sectionIds: ['A', 'B', 'C', 'D', 'foreign'] }), ctx());
    expect(out.results).toEqual([{ sectionId: 'A', status: 'queued', date: DAY, teacherId: 't-A' }, ...skipped]);
    expect(messages.send).toHaveBeenCalledTimes(1);
    expect(audit.commit).toHaveBeenCalledTimes(1);
  });

  it('a repeat the same day is a duplicate, re-audited idempotently by send id', async () => {
    const { svc, audit } = make({ status: 'duplicate' });
    const out = await svc.nudgeAttendance(body(), ctx());
    expect(out.results[0]).toMatchObject({ status: 'duplicate' });
    expect(audit.commit.mock.calls[0][3][0].mutationId).toBe('today-nudge:send-1');
  });

  it('messaging off: reports disabled and writes no audit row', async () => {
    const { svc, audit } = make({ status: 'disabled' });
    const out = await svc.nudgeAttendance(body(), ctx());
    expect(out.results[0]).toMatchObject({ status: 'disabled' });
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('a failed register read sends nothing', async () => {
    const { svc, attendance, messages, audit } = make();
    attendance.registersToRemind.mockRejectedValue(Object.assign(new Error('x'), { status: 503 }));
    await expect(svc.nudgeAttendance(body(), ctx())).rejects.toMatchObject({ status: 503 });
    expect(messages.send).not.toHaveBeenCalled();
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('the marks nudge is unchanged by the attendance switch', async () => {
    flags({ acadApprovalsInbox: 'on' });
    const { svc, marks } = make();
    marks.marksLeft.mockResolvedValue({ examIds: [], total: 0, sections: [] });
    const out = await svc.nudgeMarks({ schoolId: S, reason: 'marks_not_entered', examId: 'ex-1', academicYearId: 'ay-1', sectionIds: ['A'] }, ctx());
    expect(out.results).toEqual([{ sectionId: 'A', status: 'skipped', why: 'not_found' }]);
  });

  describe('controller', () => {
    const tenant = { tenantId: T, userId: 'u-1', globalRole: 'TenantUser' } as never;
    const req = { headers: { authorization: 'Bearer jwt' } } as never;

    it('routes attendance_not_taken to the attendance nudge with the school from the query', async () => {
      const nudges = { nudgeMarks: jest.fn(), nudgeAttendance: jest.fn().mockResolvedValue({ results: [] }) };
      const c = new ApprovalsController({} as never, nudges as never);
      await c.nudge(S, { reason: 'attendance_not_taken', date: DAY, sectionIds: ['A'], schoolId: 'school-2' } as never, tenant, req);
      expect(nudges.nudgeAttendance).toHaveBeenCalledWith(
        { schoolId: S, reason: 'attendance_not_taken', date: DAY, sectionIds: ['A'] },
        expect.objectContaining({ tenantId: T, userId: 'u-1', jwtToken: 'jwt' }),
      );
      expect(nudges.nudgeMarks).not.toHaveBeenCalled();
    });
  });
});

describe('approvalNudgeRequestSchema, attendance_not_taken', () => {
  const ok = { reason: 'attendance_not_taken', date: DAY, sectionIds: ['A'] };
  it('accepts the documented body', () => expect(approvalNudgeRequestSchema.safeParse(ok).success).toBe(true));
  it.each([
    ['no date', { date: undefined }],
    ['a date with a time', { date: `${DAY}T00:00:00Z` }],
    ['no sections', { sectionIds: [] }],
    ['51 sections', { sectionIds: Array.from({ length: 51 }, (_, i) => `s${i}`) }],
  ])('refuses %s', (_n, over) => expect(approvalNudgeRequestSchema.safeParse({ ...ok, ...over }).success).toBe(false));
  it('a marks body still needs its exam and year', () => {
    expect(approvalNudgeRequestSchema.safeParse({ reason: 'marks_not_entered', date: DAY, sectionIds: ['A'] }).success).toBe(false);
  });
});
