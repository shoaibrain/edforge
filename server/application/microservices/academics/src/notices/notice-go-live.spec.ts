import { NOTICE_GO_LIVE, NoticeGoLiveHandler, noticeGoLiveItem } from './notice-go-live';
import { EntityKeyBuilder } from '../common/entities/base.entity';

const TENANT = 'tenant-a';
const SCHOOL = '33333333-0000-4000-8000-000000000001';
const NOTICE = '44444444-0000-4000-8000-000000000001';
const AT = '2026-12-30T03:00:00.000Z';
const DUE = new Date('2026-12-30T03:05:00.000Z');

const item = (over: Record<string, unknown> = {}) => noticeGoLiveItem(TENANT, { schoolId: SCHOOL, noticeId: NOTICE, publishAt: AT, ...over } as never, new Date('2026-12-18T10:00:00.000Z'));
const notice = (over: Record<string, unknown> = {}) => ({ noticeId: NOTICE, schoolId: SCHOOL, tenantId: TENANT, status: 'published', publishAt: AT, audience: 'families', title: 'T', body: 'B', isActive: true, ...over });

function setup(stored: unknown, now = DUE) {
  const ddb = { getSystemClient: () => ({}), getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key === EntityKeyBuilder.notice(SCHOOL, NOTICE) ? stored : null)) };
  const announcer = { announceOrThrow: jest.fn().mockResolvedValue(undefined) };
  return { handler: new NoticeGoLiveHandler(ddb as never, announcer as never, () => now), announcer };
}

describe('noticeGoLiveItem', () => {
  it('is a pending outbox item first due at the publish time', () => {
    expect(item()).toMatchObject({ kind: NOTICE_GO_LIVE, status: 'pending', nextAttemptAt: AT, gsi15sk: AT, payload: { noticeId: NOTICE, publishAt: AT } });
  });
});

describe('NoticeGoLiveHandler', () => {
  it('announces the notice as it stands now, so edited text is what families get', async () => {
    const { handler, announcer } = setup(notice({ title: 'Corrected title' }));
    expect(await handler.handle(item())).toBe('announced');
    expect(announcer.announceOrThrow.mock.calls[0][0]).toMatchObject({ title: 'Corrected title' });
    expect(announcer.announceOrThrow.mock.calls[0][1]).toMatchObject({ tenantId: TENANT });
  });

  it.each([
    ['withdrawn', notice({ status: 'withdrawn' })],
    ['deleted', notice({ isActive: false })],
    ['missing', null],
    ['rescheduled', notice({ publishAt: '2026-12-31T03:00:00.000Z' })],
    ['expired', notice({ expiresAt: '2026-12-30T03:01:00.000Z' })],
  ])('sends nothing for a %s notice', async (_n, stored) => {
    const { handler, announcer } = setup(stored);
    expect(await handler.handle(item())).toBe('skipped');
    expect(announcer.announceOrThrow).not.toHaveBeenCalled();
  });

  it('throws on an early delivery so the outbox retries, and when the announcement fails', async () => {
    const early = setup(notice(), new Date('2026-12-30T02:59:00.000Z'));
    await expect(early.handler.handle(item())).rejects.toThrow(/not due/);
    expect(early.announcer.announceOrThrow).not.toHaveBeenCalled();
    const failing = setup(notice());
    failing.announcer.announceOrThrow.mockRejectedValue(new Error('down'));
    await expect(failing.handler.handle(item())).rejects.toThrow('down');
  });

  it('skips a malformed item', async () => {
    expect(await setup(notice()).handler.handle(item({ publishAt: undefined }))).toBe('skipped');
  });
});
