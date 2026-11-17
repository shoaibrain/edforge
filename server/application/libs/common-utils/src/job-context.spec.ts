/** CORE-5.B01 (XM-05): signed job contexts — tampering, age and scope are refused. */
import { JobContextError, signJobContext, verifyJobContext, JOB_CONTEXT_MAX_AGE_MS } from './job-context';

const KEY = 'k'.repeat(64);
const T0 = new Date('2026-11-17T00:00:00.000Z');
const ctx = { tenantId: 't1', actorUserId: 'u1', scopes: ['guardian:provision'] };
const reason = (fn: () => unknown) => {
  try { fn(); return 'ok'; } catch (e) { return (e as JobContextError).reason; }
};

describe('job context (CORE-5.B01)', () => {
  it('a signed context verifies, whatever order its scopes are in', () => {
    const signed = signJobContext({ ...ctx, scopes: ['b', 'a'] }, KEY, T0);
    expect(verifyJobContext({ ...signed, scopes: ['a', 'b'] }, KEY, { now: T0 })).toEqual({ tenantId: 't1', actorUserId: 'u1', scopes: ['a', 'b'], issuedAt: T0.toISOString() });
  });

  it.each([
    ['tenant', { tenantId: 't2' }],
    ['actor', { actorUserId: 'admin' }],
    ['scopes', { scopes: ['guardian:provision', 'users:delete'] }],
    ['date', { issuedAt: '2026-11-17T01:00:00.000Z' }],
  ])('changing the %s breaks the signature', (_n, change) => {
    const signed = signJobContext(ctx, KEY, T0);
    expect(reason(() => verifyJobContext({ ...signed, ...change }, KEY, { now: T0 }))).toBe('tampered');
  });

  it('another key, a missing key, or a malformed context is refused', () => {
    const signed = signJobContext(ctx, KEY, T0);
    expect(reason(() => verifyJobContext(signed, 'other-key', { now: T0 }))).toBe('tampered');
    expect(reason(() => verifyJobContext(signed, undefined, { now: T0 }))).toBe('no-key');
    expect(reason(() => verifyJobContext({ ...signed, scopes: 'x' }, KEY, { now: T0 }))).toBe('malformed');
    expect(reason(() => verifyJobContext(null, KEY))).toBe('malformed');
    expect(reason(() => signJobContext(ctx, ''))).toBe('no-key');
  });

  it('older than a day, or dated in the future, is expired', () => {
    const signed = signJobContext(ctx, KEY, T0);
    expect(reason(() => verifyJobContext(signed, KEY, { now: new Date(T0.getTime() + JOB_CONTEXT_MAX_AGE_MS + 1) }))).toBe('expired');
    expect(reason(() => verifyJobContext(signed, KEY, { now: new Date(T0.getTime() - 5 * 60_000) }))).toBe('expired');
    expect(reason(() => verifyJobContext(signed, KEY, { now: new Date(T0.getTime() + 60 * 60_000) }))).toBe('ok');
  });

  it('a job that needs a scope the context lacks is refused', () => {
    const signed = signJobContext(ctx, KEY, T0);
    expect(reason(() => verifyJobContext(signed, KEY, { now: T0, scope: 'users:delete' }))).toBe('scope');
  });
});
