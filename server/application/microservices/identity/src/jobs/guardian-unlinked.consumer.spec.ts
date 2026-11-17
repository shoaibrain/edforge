/**
 * CORE-5.B14 — identity's GuardianUnlinked consumer accepts only a well
 * formed detail signed with the shared key and no older than a day; the jobs
 * function routes the EventBridge event to it.
 */
import { Logger } from '@nestjs/common';
import { signDetail } from '@app/common-utils';
import { GuardianUnlinkedConsumer, isGuardianUnlinkedEvent, verifyGuardianUnlinked } from './guardian-unlinked.consumer';
import { createIdentityJobsHandler } from './identity-jobs';

const KEY = 'consumer-test-key';
const detail = (over: Record<string, unknown> = {}) => signDetail({
  eventType: 'GuardianUnlinked', timestamp: new Date().toISOString(), tenantId: 't1', schoolId: 'school-1', userId: 'u1', studentId: 's1',
  remainingLinkedStudentsAtSchool: 0, ...over,
}, KEY);
const envelope = (d: unknown) => ({ source: 'edforge.academics-service', 'detail-type': 'GuardianUnlinked', detail: d });

describe('GuardianUnlinked consumer (CORE-5.B14)', () => {
  beforeEach(() => { for (const l of ['log', 'warn'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('recognises only the academics GuardianUnlinked event', () => {
    expect(isGuardianUnlinkedEvent(envelope({}))).toBe(true);
    expect(isGuardianUnlinkedEvent({ ...envelope({}), source: 'someone.else' })).toBe(false);
    expect(isGuardianUnlinkedEvent({ version: 1, command: 'provisionGuardianPortal' })).toBe(false);
  });

  it('a signed, fresh, well-formed detail is accepted', () => {
    expect(verifyGuardianUnlinked(detail(), KEY)).toMatchObject({ ok: true, detail: { userId: 'u1', remainingLinkedStudentsAtSchool: 0 } });
  });

  it.each([
    ['a changed field', { ...detail(), remainingLinkedStudentsAtSchool: 3 }, 'tampered'],
    ['another key', signDetail({ ...detail(), signature: undefined } as never, 'other-key'), 'tampered'],
    ['an old event', detail({ timestamp: '2020-01-01T00:00:00.000Z' }), 'expired'],
    ['a missing user', detail({ userId: '' }), 'malformed'],
    ['a negative count', detail({ remainingLinkedStudentsAtSchool: -1 }), 'malformed'],
  ])('%s is refused', (_n, d, reason) => {
    expect(verifyGuardianUnlinked(d, KEY)).toEqual({ ok: false, reason });
  });

  it('the jobs function routes the event to the consumer; a refusal is not retried, a missing key is', async () => {
    const handler = createIdentityJobsHandler({ getApp: async () => ({ get: () => undefined }) as never, env: { JOB_CONTEXT_KEY: KEY } });
    await expect(handler(envelope(detail()))).resolves.toBe('received');
    await expect(handler(envelope({ ...detail(), userId: 'someone-else' }))).resolves.toBe('refused');
    await expect(new GuardianUnlinkedConsumer({}).handle(envelope(detail()))).rejects.toThrow('JOB_CONTEXT_KEY');
  });
});
