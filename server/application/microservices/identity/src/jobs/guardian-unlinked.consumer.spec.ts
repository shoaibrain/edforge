/**
 * CORE-5.B14 — identity's GuardianUnlinked consumer accepts only a well
 * formed detail signed with the shared key and no older than a day; the jobs
 * function routes the EventBridge event to it.
 */
import { Logger } from '@nestjs/common';
import { signDetail } from '@app/common-utils';
import { GuardianUnlinkedConsumer, isGuardianUnlinkedEvent, verifyGuardianUnlinked } from './guardian-unlinked.consumer';
import { createIdentityJobsHandler } from './identity-jobs';
import { RoleSyncService } from '../roles/role-sync.service';
import { jobTenant } from '../common/job-scope';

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
    const roleSync = { endGuardianGrant: jest.fn().mockResolvedValue('removed') };
    const app = { get: (token: unknown) => (token === RoleSyncService ? roleSync : undefined) };
    const handler = createIdentityJobsHandler({ getApp: async () => app as never, env: { JOB_CONTEXT_KEY: KEY } });
    await expect(handler(envelope(detail()))).resolves.toBe('removed');
    await expect(handler(envelope({ ...detail(), userId: 'someone-else' }))).resolves.toBe('refused');
    expect(roleSync.endGuardianGrant).toHaveBeenCalledTimes(1);
    await expect(new GuardianUnlinkedConsumer(async () => app as never, {}).handle(envelope(detail()))).rejects.toThrow('JOB_CONTEXT_KEY');
  });

  it('CORE-5.B15: a verified event ends the grant as the system actor, in the event\'s tenant scope', async () => {
    let scope: string | undefined;
    const roleSync = { endGuardianGrant: jest.fn(async () => { scope = jobTenant(); return 'kept'; }) };
    const consumer = new GuardianUnlinkedConsumer(async () => ({ get: () => roleSync }) as never, { JOB_CONTEXT_KEY: KEY });
    const d = detail({ remainingLinkedStudentsAtSchool: 1 });
    await expect(consumer.handle(envelope(d))).resolves.toBe('kept');
    expect(roleSync.endGuardianGrant).toHaveBeenCalledWith('u1', 'school-1', 's1', 1, d.timestamp, expect.objectContaining({ tenantId: 't1', userId: 'system:guardian-unlinked', jwtToken: '' }));
    expect(scope).toBe('t1');
  });
});
