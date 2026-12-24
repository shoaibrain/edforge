import { NoticeAnnouncerService } from './notice-announcer.service';
import type { NoticeEntity } from './notices.service';

const TENANT = 'tenant-a';
const SCHOOL = '33333333-0000-4000-8000-000000000001';
const NOTICE = '44444444-0000-4000-8000-000000000001';
const NOW = new Date('2026-12-18T10:00:00.000Z');
const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ctx = { tenantId: TENANT, userId: 'u-1', jwtToken: 'j', role: 'User' } as never;

const student = (n: number, grade: string, guardians: string[], extra: Record<string, unknown> = {}) => ({
  studentId: sid(n), status: 'active', currentGradeLevel: grade, guardians: guardians.map((userId) => ({ userId })), ...extra,
});

function notice(over: Partial<NoticeEntity> = {}): NoticeEntity {
  return {
    tenantId: TENANT, entityKey: `NOTICE#${SCHOOL}#${NOTICE}`, entityType: 'NOTICE', noticeId: NOTICE, schoolId: SCHOOL,
    title: 'Winter break', body: 'School closes on Friday.', audience: 'families', status: 'published', publishAt: NOW.toISOString(),
    requiresAck: false, isActive: true, ...over,
  } as NoticeEntity;
}

function setup(opts: { students?: unknown[]; audience?: unknown[]; enrolments?: Record<string, unknown[]> } = {}) {
  const ddb = {
    getSystemClient: () => ({}),
    queryGSI: jest.fn().mockResolvedValue({ items: opts.students ?? [] }),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => {
      if (prefix.startsWith('NOTICE_AUDIENCE#')) return { items: opts.audience ?? [] };
      const section = prefix.split('#')[2];
      return { items: opts.enrolments?.[section] ?? [] };
    }),
  };
  const identity = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
  const systemMessages = { send: jest.fn().mockResolvedValue({ status: 'queued', sendId: 'x', recipients: 1 }) };
  const svc = new NoticeAnnouncerService(ddb as never, identity as never, systemMessages as never);
  return { svc, ddb, systemMessages };
}

describe('NoticeAnnouncerService (#1798)', () => {
  const students = [student(1, '5', ['g1', 'g2']), student(2, '6', ['g3']), student(3, '5', ['g1'], { portalUserId: 'p3' }), student(4, '5', ['g9'], { status: 'inactive' })];

  it('sends a whole-school notice to every active student\'s guardians and portal students, once per guardian', async () => {
    const { svc, systemMessages } = setup({ students });
    await svc.announce(notice(), ctx, NOW);
    expect(systemMessages.send).toHaveBeenCalledTimes(1);
    const [c, input] = systemMessages.send.mock.calls[0];
    expect(c).toEqual({ tenantId: TENANT });
    expect(input).toMatchObject({
      schoolId: SCHOOL, source: 'notices.published', dedupeKey: `${NOTICE}:0`, category: 'notice', title: 'Winter break', body: 'School closes on Friday.',
      link: `/notices/${NOTICE}`, channels: ['in_app', 'push'],
    });
    expect(input.recipients).toEqual(['guardian:g1', 'guardian:g2', 'guardian:g3', `student:${sid(3)}`]);
  });

  it('leaves out guardians with a contact restriction and the families of students who have left', async () => {
    const { svc, systemMessages } = setup({ students: [
      { ...student(1, '5', []), guardians: [{ userId: 'g1' }, { userId: 'g2', contactRestricted: true }] },
      student(2, '5', ['g3'], { status: 'withdrawn', portalUserId: 'p2' }),
      student(3, '5', ['g4'], { status: 'graduated' }),
      student(4, '5', ['g5'], { status: 'transferred' }),
      student(5, '5', ['g6'], { mergedIntoStudentId: sid(1) }),
      student(6, '5', ['g7'], { primarySchoolId: 'another-school' }),
    ] });
    await svc.announce(notice(), ctx, NOW);
    expect(systemMessages.send.mock.calls[0][1].recipients).toEqual(['guardian:g1']);
  });

  it('follows the notice board\'s filters: a grade, a classroom, or a tag audience each reach their students', async () => {
    const grade = setup({ students });
    await grade.svc.announce(notice({ gradeLevels: ['6'] }), ctx, NOW);
    expect(grade.systemMessages.send.mock.calls[0][1].recipients).toEqual(['guardian:g3']);

    const room = setup({ students, enrolments: { 's-1': [{ studentId: sid(1), isActive: true, enrolledAt: '2026-04-01T00:00:00.000Z' }, { studentId: sid(2), isActive: false, enrolledAt: '2026-04-01T00:00:00.000Z' }, { studentId: sid(3), isActive: true, enrolledAt: '2999-01-01T00:00:00.000Z' }] } });
    await room.svc.announce(notice({ sectionIds: ['s-1'] }), ctx, NOW);
    expect(room.systemMessages.send.mock.calls[0][1].recipients).toEqual(['guardian:g1', 'guardian:g2']);

    const tagged = setup({ students, audience: [{ studentId: sid(2), gen: 'g-now' }, { studentId: sid(1), gen: 'g-old' }] });
    await tagged.svc.announce(notice({ tagIds: ['t'], audienceGen: 'g-now' }), ctx, NOW);
    expect(tagged.systemMessages.send.mock.calls[0][1].recipients).toEqual(['guardian:g3']);
  });

  it('does not announce a notice scheduled for later: it could not be called back if withdrawn or edited', async () => {
    const { svc, systemMessages, ddb } = setup({ students });
    await svc.announce(notice({ publishAt: '2026-12-20T03:00:00.000Z' }), ctx, NOW);
    expect(systemMessages.send).not.toHaveBeenCalled();
    expect(ddb.queryGSI).not.toHaveBeenCalled();
  });

  it('announces nothing for a staff notice, a draft, or when nobody is reached', async () => {
    const a = setup({ students });
    await a.svc.announce(notice({ audience: 'staff' }), ctx, NOW);
    await a.svc.announce(notice({ status: 'draft' }), ctx, NOW);
    const b = setup({ students: [] });
    await b.svc.announce(notice(), ctx, NOW);
    expect(a.systemMessages.send).not.toHaveBeenCalled();
    expect(b.systemMessages.send).not.toHaveBeenCalled();
  });

  it('splits a very large audience into sends of at most 3000, each with its own dedupe key', async () => {
    const many = Array.from({ length: 3200 }, (_, i) => student(i + 1, '5', [`g${String(i).padStart(5, '0')}`]));
    const { svc, systemMessages } = setup({ students: many });
    await svc.announce(notice(), ctx, NOW);
    expect(systemMessages.send.mock.calls.map((c) => [c[1].dedupeKey, c[1].recipients.length])).toEqual([[`${NOTICE}:0`, 3000], [`${NOTICE}:1`, 200]]);
  });

  it('never fails the publish when sending breaks', async () => {
    const { svc, systemMessages } = setup({ students });
    systemMessages.send.mockRejectedValue(new Error('down'));
    await expect(svc.announce(notice(), ctx, NOW)).resolves.toBeUndefined();
  });

  it('announceOrThrow lets a failure out so the go-live job retries', async () => {
    const { svc, systemMessages } = setup({ students });
    systemMessages.send.mockRejectedValue(new Error('down'));
    await expect(svc.announceOrThrow(notice(), ctx, NOW)).rejects.toThrow('down');
  });
});
