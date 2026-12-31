/**
 * CORE-11.B01 — identity's PortalAccessChanged consumer accepts only a well
 * formed, signed, fresh detail; on a transfer it grants at the new school
 * before ending at the old one, at the end of a POL-05 window it only ends;
 * the jobs function routes the event to it.
 */
import { Logger } from '@nestjs/common';
import { signDetail } from '@app/common-utils';
import { isPortalAccessChangedEvent, PORTAL_ACCESS_ACTOR, PortalAccessChangedConsumer, verifyPortalAccessChanged } from './portal-access-changed.consumer';
import { createIdentityJobsHandler } from './identity-jobs';
import { RoleSyncService } from '../roles/role-sync.service';
import { jobTenant } from '../common/job-scope';

const KEY = 'consumer-test-key';
const detail = (over: Record<string, unknown> = {}) => signDetail({
  eventType: 'PortalAccessChanged', timestamp: new Date().toISOString(), tenantId: 't1', userId: 'u1', studentId: 's1', role: 'Parent',
  fromSchoolId: 'school-old', toSchoolId: 'school-new', remainingLinkedStudentsAtFromSchool: 0, ...over,
}, KEY);
/** The same detail with no new school, re-signed: the end of a POL-05 window. */
const ending = (over: Record<string, unknown> = {}) => {
  const d: Record<string, unknown> = { ...detail(over) };
  for (const k of ['toSchoolId', 'signature']) delete d[k];
  return signDetail(d, KEY);
};
const envelope = (d: unknown) => ({ source: 'edforge.academics-service', 'detail-type': 'PortalAccessChanged', detail: d });

function roleSyncMock(order: string[] = []) {
  return {
    guardianEndedSince: jest.fn(async () => false),
    revokeGuardianGrant: jest.fn(async () => 'removed'),
    assignSchoolRole: jest.fn(async (...a: unknown[]) => { order.push(`grant:${a[1]}:${a[2]}`); }),
    endGuardianGrant: jest.fn(async (...a: unknown[]) => { order.push(`end-guardian:${a[1]}`); return 'removed'; }),
    endStudentGrant: jest.fn(async (...a: unknown[]) => { order.push(`end-student:${a[1]}`); return 'removed'; }),
  };
}

describe('PortalAccessChanged consumer (CORE-11.B01)', () => {
  beforeEach(() => { for (const l of ['log', 'warn'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('recognises only the academics PortalAccessChanged event', () => {
    expect(isPortalAccessChangedEvent(envelope({}))).toBe(true);
    expect(isPortalAccessChangedEvent({ ...envelope({}), source: 'someone.else' })).toBe(false);
    expect(isPortalAccessChangedEvent({ ...envelope({}), 'detail-type': 'GuardianUnlinked' })).toBe(false);
  });

  it('a signed, fresh, well-formed detail is accepted, with or without a new school', () => {
    expect(verifyPortalAccessChanged(detail(), KEY)).toMatchObject({ ok: true, detail: { userId: 'u1', toSchoolId: 'school-new' } });
    expect(verifyPortalAccessChanged(ending(), KEY)).toMatchObject({ ok: true });
  });

  it.each([
    ['a changed school', { ...detail(), toSchoolId: 'school-elsewhere' }, 'tampered'],
    ['another key', signDetail({ ...detail(), signature: undefined } as never, 'other-key'), 'tampered'],
    ['an old event', detail({ timestamp: '2020-01-01T00:00:00.000Z' }), 'expired'],
    ['a staff role', detail({ role: 'Teacher' }), 'malformed'],
    ['a missing old school', detail({ fromSchoolId: '' }), 'malformed'],
    ['an empty new school', detail({ toSchoolId: '' }), 'malformed'],
    ['a negative count', detail({ remainingLinkedStudentsAtFromSchool: -1 }), 'malformed'],
  ])('%s is refused', (_n, d, reason) => {
    expect(verifyPortalAccessChanged(d, KEY)).toEqual({ ok: false, reason });
  });

  it('a transfer grants at the new school first, then ends at the old one, as the system actor in the event\'s tenant', async () => {
    const order: string[] = [];
    let scope: string | undefined;
    const roleSync = roleSyncMock(order);
    roleSync.endGuardianGrant.mockImplementation(async (...a: unknown[]) => { scope = jobTenant(); order.push(`end-guardian:${a[1]}`); return 'kept'; });
    const consumer = new PortalAccessChangedConsumer(async () => ({ get: () => roleSync }) as never, { JOB_CONTEXT_KEY: KEY });
    const d = detail({ remainingLinkedStudentsAtFromSchool: 1 });
    await expect(consumer.handle(envelope(d))).resolves.toEqual({ granted: true, ended: 'kept' });
    expect(order).toEqual(['grant:school-new:Parent', 'end-guardian:school-old']);
    expect(roleSync.assignSchoolRole).toHaveBeenCalledWith('u1', 'school-new', 'Parent', expect.objectContaining({ tenantId: 't1', userId: PORTAL_ACCESS_ACTOR, jwtToken: '' }), 's1');
    expect(roleSync.endGuardianGrant).toHaveBeenCalledWith('u1', 'school-old', 's1', 1, d.timestamp, expect.objectContaining({ userId: PORTAL_ACCESS_ACTOR }));
    expect(scope).toBe('t1');
  });

  it('the end of the window only ends; a student\'s own login ends its Student grant', async () => {
    const roleSync = roleSyncMock();
    const consumer = new PortalAccessChangedConsumer(async () => ({ get: () => roleSync }) as never, { JOB_CONTEXT_KEY: KEY });
    const d = ending({ role: 'Student' });
    await expect(consumer.handle(envelope(d))).resolves.toEqual({ granted: false, ended: 'removed' });
    expect(roleSync.assignSchoolRole).not.toHaveBeenCalled();
    expect(roleSync.endGuardianGrant).not.toHaveBeenCalled();
    expect(roleSync.endStudentGrant).toHaveBeenCalledWith('u1', 'school-old', 's1', d.timestamp, expect.objectContaining({ userId: PORTAL_ACCESS_ACTOR }));
  });

  it('a link at one school (same school both sides) grants that child only and ends nothing', async () => {
    const order: string[] = [];
    const roleSync = roleSyncMock(order);
    const consumer = new PortalAccessChangedConsumer(async () => ({ get: () => roleSync }) as never, { JOB_CONTEXT_KEY: KEY });
    await expect(consumer.handle(envelope(detail({ fromSchoolId: 'school-1', toSchoolId: 'school-1' })))).resolves.toEqual({ granted: true, ended: 'none' });
    expect(order).toEqual(['grant:school-1:Parent']);
    expect(roleSync.assignSchoolRole).toHaveBeenCalledWith('u1', 'school-1', 'Parent', expect.objectContaining({ userId: PORTAL_ACCESS_ACTOR }), 's1');
    expect(roleSync.endGuardianGrant).not.toHaveBeenCalled();
  });

  it('a link grant older than the recorded unlink is dropped, not applied', async () => {
    const roleSync = roleSyncMock();
    roleSync.guardianEndedSince.mockResolvedValueOnce(true);
    const consumer = new PortalAccessChangedConsumer(async () => ({ get: () => roleSync }) as never, { JOB_CONTEXT_KEY: KEY });
    const linkedAt = '2026-12-17T10:00:00.000Z';
    await expect(consumer.handle(envelope(detail({ fromSchoolId: 'school-1', toSchoolId: 'school-1', linkedAt })))).resolves.toEqual({ granted: false, ended: 'none' });
    expect(roleSync.guardianEndedSince).toHaveBeenCalledWith('u1', 'school-1', 's1', linkedAt, expect.objectContaining({ userId: PORTAL_ACCESS_ACTOR }));
    expect(roleSync.assignSchoolRole).not.toHaveBeenCalled();
  });

  it('a record that appears while the grant is being written revokes that child\'s grant', async () => {
    const roleSync = roleSyncMock();
    roleSync.guardianEndedSince.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const consumer = new PortalAccessChangedConsumer(async () => ({ get: () => roleSync }) as never, { JOB_CONTEXT_KEY: KEY });
    await expect(consumer.handle(envelope(detail({ fromSchoolId: 'school-1', toSchoolId: 'school-1', linkedAt: '2026-12-17T10:00:00.000Z' })))).resolves.toEqual({ granted: false, ended: 'removed' });
    expect(roleSync.assignSchoolRole).toHaveBeenCalledTimes(1);
    expect(roleSync.revokeGuardianGrant).toHaveBeenCalledWith('u1', 'school-1', 's1', expect.objectContaining({ userId: PORTAL_ACCESS_ACTOR }));
  });

  it('a cross-school transfer also guards against an unlink older/newer at toSchoolId before granting', async () => {
    const roleSync = roleSyncMock();
    roleSync.guardianEndedSince.mockResolvedValueOnce(true);
    const consumer = new PortalAccessChangedConsumer(async () => ({ get: () => roleSync }) as never, { JOB_CONTEXT_KEY: KEY });
    const linkedAt = '2026-12-17T10:00:00.000Z';
    await expect(consumer.handle(envelope(detail({ fromSchoolId: 'school-1', toSchoolId: 'school-2', linkedAt })))).resolves.toEqual({ granted: false, ended: 'removed' });
    expect(roleSync.guardianEndedSince).toHaveBeenCalledWith('u1', 'school-2', 's1', linkedAt, expect.objectContaining({ userId: PORTAL_ACCESS_ACTOR }));
    expect(roleSync.assignSchoolRole).not.toHaveBeenCalled();
    expect(roleSync.endGuardianGrant).toHaveBeenCalledWith('u1', 'school-1', 's1', 0, linkedAt, expect.objectContaining({ userId: PORTAL_ACCESS_ACTOR }));
  });

  it('a cross-school Parent transfer without linkedAt falls back to timestamp for guardianEndedSince; a Student transfer skips guardian checks', async () => {
    const parentSync = roleSyncMock();
    parentSync.guardianEndedSince.mockResolvedValueOnce(true);
    const parentConsumer = new PortalAccessChangedConsumer(async () => ({ get: () => parentSync }) as never, { JOB_CONTEXT_KEY: KEY });
    const parentDetail = detail({ fromSchoolId: 'school-1', toSchoolId: 'school-2' });
    await expect(parentConsumer.handle(envelope(parentDetail))).resolves.toEqual({ granted: false, ended: 'removed' });
    expect(parentSync.guardianEndedSince).toHaveBeenCalledWith('u1', 'school-2', 's1', parentDetail.timestamp, expect.objectContaining({ userId: PORTAL_ACCESS_ACTOR }));
    expect(parentSync.assignSchoolRole).not.toHaveBeenCalled();

    const studentSync = roleSyncMock();
    const studentConsumer = new PortalAccessChangedConsumer(async () => ({ get: () => studentSync }) as never, { JOB_CONTEXT_KEY: KEY });
    const studentDetail = detail({ role: 'Student', fromSchoolId: 'school-1', toSchoolId: 'school-2', linkedAt: '2026-12-17T10:00:00.000Z' });
    await expect(studentConsumer.handle(envelope(studentDetail))).resolves.toEqual({ granted: true, ended: 'removed' });
    expect(studentSync.guardianEndedSince).not.toHaveBeenCalled();
    expect(studentSync.assignSchoolRole).toHaveBeenCalledWith('u1', 'school-2', 'Student', expect.objectContaining({ userId: PORTAL_ACCESS_ACTOR }), 's1');
    expect(studentSync.endStudentGrant).toHaveBeenCalledWith('u1', 'school-1', 's1', '2026-12-17T10:00:00.000Z', expect.objectContaining({ userId: PORTAL_ACCESS_ACTOR }));
  });

  it('a malformed linkedAt is refused', () => {
    expect(verifyPortalAccessChanged(detail({ fromSchoolId: 'school-1', toSchoolId: 'school-1', linkedAt: 'soon' }), KEY)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('a failed grant throws, so the event retries and the old school is not ended first', async () => {
    const roleSync = roleSyncMock();
    roleSync.assignSchoolRole.mockRejectedValueOnce(new Error('ddb down'));
    const consumer = new PortalAccessChangedConsumer(async () => ({ get: () => roleSync }) as never, { JOB_CONTEXT_KEY: KEY });
    await expect(consumer.handle(envelope(detail()))).rejects.toThrow('ddb down');
    expect(roleSync.endGuardianGrant).not.toHaveBeenCalled();
  });

  it('the jobs function routes the event to the consumer; a refusal is not retried, a missing key is', async () => {
    const roleSync = roleSyncMock();
    const app = { get: (token: unknown) => (token === RoleSyncService ? roleSync : undefined) };
    const handler = createIdentityJobsHandler({ getApp: async () => app as never, env: { JOB_CONTEXT_KEY: KEY } });
    await expect(handler(envelope(detail()))).resolves.toEqual({ granted: true, ended: 'removed' });
    await expect(handler(envelope({ ...detail(), userId: 'someone-else' }))).resolves.toBe('refused');
    expect(roleSync.assignSchoolRole).toHaveBeenCalledTimes(1);
    await expect(new PortalAccessChangedConsumer(async () => app as never, {}).handle(envelope(detail()))).rejects.toThrow('JOB_CONTEXT_KEY');
  });
});
