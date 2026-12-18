/**
 * #1601 — Today nudges: POST /academics/approvals/nudges?schoolId=.
 */
import { Logger } from '@nestjs/common';
import { ApprovalsNudgesService, NUDGE_SOURCE } from './approvals-nudges.service';
import { ApprovalsController } from './approvals.controller';

const T = 'tenant-1';
const S = 'school-1';
const ctx = (over: Record<string, unknown> = {}) => ({ tenantId: T, userId: 'u-1', jwtToken: 'jwt', role: 'TenantUser', ...over }) as never;
const row = (sectionId: string, over: Record<string, unknown> = {}) => ({
  examId: 'ex-1', examName: 'Second Terminal', examStatus: 'in_progress', sectionId, sectionName: `7${sectionId}`, courseId: 'c-1', courseName: 'Science',
  primaryTeacherId: `t-${sectionId}`, expected: 30, entered: 20, marksLeft: 10, ...over,
});
const body = (over: Record<string, unknown> = {}) => ({ schoolId: S, reason: 'marks_not_entered' as const, examId: 'ex-1', academicYearId: 'ay-1', sectionIds: ['A'], ...over });

function make(opts: { scope?: string; rows?: unknown[]; status?: string } = {}) {
  const client = { c: 1 };
  const ddb = { getClient: jest.fn().mockResolvedValue(client) };
  const scope = { type: opts.scope ?? 'school', sectionIds: [], studentIds: [], sections: [] };
  const dataScope = { resolveScope: jest.fn().mockResolvedValue(scope) };
  const identity = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
  const audit = { commit: jest.fn().mockResolvedValue('committed') };
  const marks = { marksLeft: jest.fn().mockResolvedValue({ examIds: ['ex-1'], total: 0, sections: opts.rows ?? [row('A')] }) };
  const messages = { send: jest.fn(async () => ({ status: opts.status ?? 'queued', sendId: 'send-1', recipients: 1 })) };
  const svc = new ApprovalsNudgesService(ddb as never, dataScope as never, identity as never, audit as never, marks as never, messages as never);
  return { svc, ddb, dataScope, audit, marks, messages, client, scope };
}

describe('ApprovalsNudgesService', () => {
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadApprovalsInbox: 'on' } }); jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {}); });
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.restoreAllMocks(); });

  it('flag off: 404 APPROVALS_INBOX_DISABLED before any read or send', async () => {
    delete process.env.CORE_FLAGS_JSON;
    const { svc, dataScope, messages } = make();
    await expect(svc.nudgeMarks(body(), ctx())).rejects.toMatchObject({ status: 404, response: { code: 'APPROVALS_INBOX_DISABLED' } });
    expect(dataScope.resolveScope).not.toHaveBeenCalled();
    expect(messages.send).not.toHaveBeenCalled();
  });

  it.each([
    ['wrong reason', { reason: 'other' }],
    ['no exam', { examId: '' }],
    ['no year', { academicYearId: '' }],
    ['no sections', { sectionIds: [] }],
    ['too many sections', { sectionIds: Array.from({ length: 51 }, (_, i) => `s${i}`) }],
  ])('400 NUDGE_INVALID: %s', async (_n, over) => {
    const { svc, messages } = make();
    await expect(svc.nudgeMarks(body(over) as never, ctx())).rejects.toMatchObject({ status: 400, response: { code: 'NUDGE_INVALID' } });
    expect(messages.send).not.toHaveBeenCalled();
  });

  it('403 NUDGE_LEADER_ONLY for a teacher (section scope) at that school', async () => {
    const { svc, dataScope, marks, messages } = make({ scope: 'section' });
    await expect(svc.nudgeMarks(body(), ctx())).rejects.toMatchObject({ status: 403, response: { code: 'NUDGE_LEADER_ONLY' } });
    expect(dataScope.resolveScope).toHaveBeenCalledWith('u-1', S, expect.anything());
    expect(marks.marksLeft).not.toHaveBeenCalled();
    expect(messages.send).not.toHaveBeenCalled();
  });

  it('sends one in-app reminder to the classroom primary teacher and audits it', async () => {
    const { svc, messages, audit, marks, client, scope } = make();
    const out = await svc.nudgeMarks(body(), ctx());
    expect(out.results).toEqual([{ sectionId: 'A', status: 'queued', marksLeft: 10 }]);
    expect(marks.marksLeft).toHaveBeenCalledWith(client, expect.anything(), S, 'ay-1', scope);
    const [, msg] = (messages.send.mock.calls[0] as unknown) as [unknown, Record<string, unknown>];
    expect(msg).toMatchObject({ schoolId: S, source: NUDGE_SOURCE, category: 'reminder', recipients: ['staff:t-A'], channels: ['in_app'], title: 'Marks to enter: Second Terminal' });
    expect(msg.dedupeKey).toMatch(/^marks:ex-1:A:\d{4}-\d{2}-\d{2}$/);
    expect(msg.body).toBe('10 marks are still to enter for 7A · Science in Second Terminal.');
    expect(audit.commit).toHaveBeenCalledWith(client, expect.anything(), [], [expect.objectContaining({
      schoolId: S, action: 'TODAY_NUDGE_SENT', target: { type: 'SystemMessage', id: 'send-1' }, mutationId: 'today-nudge:send-1',
      after: { reason: 'marks_not_entered', examId: 'ex-1', sectionId: 'A', marksLeft: 10 },
    })]);
  });

  it('IDOR: a section or exam not in the caller school marks-left rows is skipped, nothing sent', async () => {
    const { svc, messages, audit } = make({ rows: [row('A'), row('B', { examId: 'ex-other' })] });
    const out = await svc.nudgeMarks(body({ sectionIds: ['B', 'foreign-section'] }), ctx());
    expect(out.results).toEqual([
      { sectionId: 'B', status: 'skipped', why: 'not_found' },
      { sectionId: 'foreign-section', status: 'skipped', why: 'not_found' },
    ]);
    expect(messages.send).not.toHaveBeenCalled();
    expect(audit.commit).not.toHaveBeenCalled();
  });

  it('skips a classroom with no marks left or no primary teacher; sums marks across subjects', async () => {
    const { svc, messages } = make({ rows: [row('A', { marksLeft: 0 }), row('B', { primaryTeacherId: undefined }), row('C', { marksLeft: 1 }), row('C', { courseId: 'c-2', marksLeft: 0 })] });
    const out = await svc.nudgeMarks(body({ sectionIds: ['A', 'B', 'C', 'C'] }), ctx());
    expect(out.results).toEqual([
      { sectionId: 'A', status: 'skipped', why: 'no_marks_left' },
      { sectionId: 'B', status: 'skipped', why: 'no_teacher' },
      { sectionId: 'C', status: 'queued', marksLeft: 1 },
    ]);
    expect(messages.send).toHaveBeenCalledTimes(1);
    expect(((messages.send.mock.calls[0] as unknown) as [unknown, { body: string }])[1].body).toMatch(/^1 mark is still/);
  });

  it('a duplicate (same exam, classroom and day) re-audits idempotently by send id', async () => {
    const { svc, audit } = make({ status: 'duplicate' });
    const out = await svc.nudgeMarks(body(), ctx());
    expect(out.results[0]).toMatchObject({ status: 'duplicate' });
    expect(audit.commit.mock.calls[0][3][0].mutationId).toBe('today-nudge:send-1');
  });

  it('messaging turned off: reports disabled and writes no audit row', async () => {
    const { svc, audit } = make({ status: 'disabled' });
    const out = await svc.nudgeMarks(body(), ctx());
    expect(out.results[0]).toMatchObject({ status: 'disabled' });
    expect(audit.commit).not.toHaveBeenCalled();
  });

  describe('controller', () => {
    const tenant = { tenantId: T, userId: 'u-1', globalRole: 'TenantUser' } as never;
    const req = { headers: { authorization: 'Bearer jwt' } } as never;

    it('400 SCHOOL_ID_REQUIRED without schoolId', async () => {
      const nudges = { nudgeMarks: jest.fn() };
      const c = new ApprovalsController({} as never, nudges as never);
      await expect(c.nudge('', body() as never, tenant, req)).rejects.toMatchObject({ status: 400 });
      expect(nudges.nudgeMarks).not.toHaveBeenCalled();
    });

    it('takes schoolId from the query (never the body) and the caller token', async () => {
      const nudges = { nudgeMarks: jest.fn().mockResolvedValue({ results: [] }) };
      const c = new ApprovalsController({} as never, nudges as never);
      await c.nudge(S, { ...body({ schoolId: 'school-2', sectionIds: ['A'] }) } as never, tenant, req);
      expect(nudges.nudgeMarks).toHaveBeenCalledWith(
        { schoolId: S, reason: 'marks_not_entered', examId: 'ex-1', academicYearId: 'ay-1', sectionIds: ['A'] },
        expect.objectContaining({ tenantId: T, userId: 'u-1', jwtToken: 'jwt' }),
      );
    });
  });
});

import { approvalNudgeRequestSchema } from '@aibrains/shared-types';
describe('approvalNudgeRequestSchema', () => {
  const ok = { reason: 'marks_not_entered', examId: 'ex-1', academicYearId: 'ay-1', sectionIds: ['A'] };
  it('accepts the documented body', () => expect(approvalNudgeRequestSchema.safeParse(ok).success).toBe(true));
  it.each([
    ['another reason', { reason: 'other' }],
    ['no sections', { sectionIds: [] }],
    ['51 sections', { sectionIds: Array.from({ length: 51 }, (_, i) => `s${i}`) }],
    ['a non-string section', { sectionIds: ['A', 7] }],
    ['no exam', { examId: '' }],
  ])('refuses %s', (_n, over) => expect(approvalNudgeRequestSchema.safeParse({ ...ok, ...over }).success).toBe(false));
});
