/**
 * CORE-8.B01 (LC-10, DATA-10) — the account status from the USER row and
 * Cognito; the first sign-in moves a pending account to active (once);
 * JIT self-heal does not make a Cognito-disabled user active.
 */
import { accountStatusOf, INVITE_VALID_DAYS, PRESENCE_MIN_INTERVAL_MS, recordJoined, recordPresence, recordSignIn } from './account-status';
import { LifecycleTable } from '../staff/staff-lifecycle-table.fixture';

const NOW = new Date('2026-11-17T10:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

describe('accountStatusOf (CORE-8.B01)', () => {
  it.each([
    ['pending, invited 2 days ago, Cognito FORCE_CHANGE_PASSWORD', 'invited', { status: 'pending', createdAt: daysAgo(2) }, { enabled: true, userStatus: 'FORCE_CHANGE_PASSWORD' }],
    ['pending, invited 8 days ago, never signed in', 'expired', { status: 'pending', createdAt: daysAgo(8) }, { enabled: true, userStatus: 'FORCE_CHANGE_PASSWORD' }],
    ['pending, re-invited yesterday after an old invite', 'invited', { status: 'pending', createdAt: daysAgo(30), lastInvitedAt: daysAgo(1) }, {}],
    ['pending exactly at the validity edge', 'expired', { status: 'pending', createdAt: daysAgo(INVITE_VALID_DAYS) }, {}],
    ['pending but signed in (R2 drift)', 'active', { status: 'pending', createdAt: daysAgo(30), lastLoginAt: daysAgo(1) }, {}],
    ['pending, Cognito CONFIRMED (password set, row not yet updated)', 'active', { status: 'pending', createdAt: daysAgo(30) }, { userStatus: 'CONFIRMED' }],
    ['active', 'active', { status: 'active' }, {}],
    ['active in the row, disabled in Cognito', 'disabled', { status: 'active' }, { enabled: false }],
    ['inactive', 'disabled', { status: 'inactive', lastLoginAt: daysAgo(3) }, {}],
    ['suspended', 'disabled', { status: 'suspended' }, {}],
    ['locked', 'disabled', { status: 'locked' }, {}],
    ['pending without a creation date', 'invited', { status: 'pending' }, {}],
  ] as const)('%s → %s', (_n, expected, row, cognito) => {
    expect(accountStatusOf(row, cognito, NOW)).toBe(expected);
  });
});

describe('recordSignIn (CORE-8.B01)', () => {
  const T = 't1';
  const seed = (status: string) => {
    const table = new LifecycleTable();
    table.rows.set(`${T}|USER#u1`, { tenantId: T, entityKey: 'USER#u1', entityType: 'USER', userId: 'u1', status, createdAt: daysAgo(3) });
    return table;
  };

  it('the first sign-in of a pending account activates it once, with the last-active fields', async () => {
    const table = seed('pending');
    const user = await recordSignIn(table as never, {} as never, T, 'u1', { ipAddress: '203.0.113.9', now: NOW.toISOString() });
    expect(user).toMatchObject({ status: 'active', activatedAt: NOW.toISOString(), lastLoginAt: NOW.toISOString(), lastLoginIp: '203.0.113.9' });
    const later = '2026-11-18T09:00:00.000Z';
    await recordSignIn(table as never, {} as never, T, 'u1', { now: later });
    expect(table.rows.get(`${T}|USER#u1`)).toMatchObject({ status: 'active', activatedAt: NOW.toISOString(), lastLoginAt: later, lastLoginIp: '203.0.113.9' });
  });

  it.each(['active', 'inactive', 'suspended'])('a %s account keeps its status; only the last-active fields change', async (status) => {
    const table = seed(status);
    const update = jest.spyOn(table, 'updateItem');
    await recordSignIn(table as never, {} as never, T, 'u1', { now: NOW.toISOString() });
    expect(table.rows.get(`${T}|USER#u1`)).toMatchObject({ status, lastLoginAt: NOW.toISOString() });
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('a concurrent activation that lost the condition returns the row as read', async () => {
    const table = seed('pending');
    const real = table.updateItem.bind(table);
    jest.spyOn(table, 'updateItem')
      .mockImplementationOnce(real)
      .mockRejectedValueOnce(Object.assign(new Error('cc'), { name: 'ConditionalCheckFailedException' }));
    await expect(recordSignIn(table as never, {} as never, T, 'u1', { now: NOW.toISOString() })).resolves.toMatchObject({ status: 'pending' });
  });

  it('#1886: the activation hook runs on the first sign-in only, and not for a lost race', async () => {
    const table = seed('pending');
    const onActivated = jest.fn().mockResolvedValue(undefined);
    await recordSignIn(table as never, {} as never, T, 'u1', { now: NOW.toISOString(), onActivated });
    await recordSignIn(table as never, {} as never, T, 'u1', { now: daysAgo(-1), onActivated });
    expect(onActivated).toHaveBeenCalledTimes(1);
    expect(onActivated.mock.calls[0][0]).toMatchObject({ status: 'active', userId: 'u1' });

    const raced = seed('pending');
    const real = raced.updateItem.bind(raced);
    jest.spyOn(raced, 'updateItem')
      .mockImplementationOnce(real)
      .mockRejectedValueOnce(Object.assign(new Error('cc'), { name: 'ConditionalCheckFailedException' }));
    const lost = jest.fn();
    await recordSignIn(raced as never, {} as never, T, 'u1', { now: NOW.toISOString(), onActivated: lost });
    expect(lost).not.toHaveBeenCalled();
  });

  it('CORE-8.B07: a user with no USER row gets no stub row; nothing is written', async () => {
    const table = new LifecycleTable();
    await expect(recordSignIn(table as never, {} as never, T, 'ghost', { ipAddress: '203.0.113.9', now: NOW.toISOString() })).resolves.toBeUndefined();
    expect(table.rows.has(`${T}|USER#ghost`)).toBe(false);
  });

  it('CORE-8.B07: the update is conditioned on the row existing', async () => {
    const table = seed('active');
    const update = jest.spyOn(table, 'updateItem');
    await recordSignIn(table as never, {} as never, T, 'u1', { now: NOW.toISOString() });
    expect(update.mock.calls[0][5]).toBe('attribute_exists(entityType)');
  });

  it('any other failure is thrown', async () => {
    const table = seed('active');
    jest.spyOn(table, 'updateItem').mockRejectedValueOnce(Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' }));
    await expect(recordSignIn(table as never, {} as never, T, 'u1')).rejects.toThrow('throttled');
  });
});

describe('recordPresence', () => {
  const T = 't1';
  const NOW_MS = NOW.getTime();
  const seed = (extra: Record<string, unknown> = {}) => {
    const table = new LifecycleTable();
    table.rows.set(`${T}|USER#u1`, { tenantId: T, entityKey: 'USER#u1', entityType: 'USER', userId: 'u1', status: 'active', ...extra });
    return table;
  };

  it('writes lastSeenAt the first time', async () => {
    const table = seed();
    const out = await recordPresence(table as never, {} as never, T, 'u1', NOW_MS);
    expect(out).toEqual({ lastSeenAt: NOW.toISOString(), recorded: true });
    expect(table.rows.get(`${T}|USER#u1`)?.lastSeenAt).toBe(NOW.toISOString());
  });

  it('does not write again inside the throttle window', async () => {
    const recent = new Date(NOW_MS - PRESENCE_MIN_INTERVAL_MS / 2).toISOString();
    const table = seed({ lastSeenAt: recent });
    const out = await recordPresence(table as never, {} as never, T, 'u1', NOW_MS);
    expect(out.recorded).toBe(false);
    expect(table.rows.get(`${T}|USER#u1`)?.lastSeenAt).toBe(recent);
  });

  it('writes again once the window has passed', async () => {
    const old = new Date(NOW_MS - PRESENCE_MIN_INTERVAL_MS - 1000).toISOString();
    const table = seed({ lastSeenAt: old });
    const out = await recordPresence(table as never, {} as never, T, 'u1', NOW_MS);
    expect(out.recorded).toBe(true);
  });

  it('writes nothing for a missing user row', async () => {
    const table = new LifecycleTable();
    const out = await recordPresence(table as never, {} as never, T, 'ghost', NOW_MS);
    expect(out.recorded).toBe(false);
    expect(table.rows.size).toBe(0);
  });
});

describe('recordJoined (#1886)', () => {
  const T = 't1';
  const joined = (table: LifecycleTable) => [...table.rows.values()].filter((r) => r.entityType === 'PEOPLE_AUDIT' && r.action === 'USER_JOINED');
  const role = (schoolId: string, extra: Record<string, unknown> = {}) => ({ tenantId: T, entityKey: `USER#u1#ROLE#${schoolId}`, entityType: 'ROLE_ASSIGNMENT', userId: 'u1', schoolId, role: 'Teacher', isActive: true, ...extra });

  it('writes one row per school where the user holds a live role, so each school\'s principal reads it', async () => {
    const table = new LifecycleTable();
    for (const r of [role('s1'), role('s2'), role('s3', { isActive: false }), role('s4', { expiresAt: daysAgo(1) })]) table.rows.set(`${T}|${r.entityKey}`, r);
    await expect(recordJoined(table as never, {} as never, T, { userId: 'u1' }, NOW)).resolves.toBe(2);
    const rows = joined(table);
    expect(rows.map((r) => (r.subject as { schoolId?: string }).schoolId).sort()).toEqual(['s1', 's2']);
    expect(rows[0]).toMatchObject({ target: { type: 'USER', id: 'u1' }, actor: { userId: 'u1', kind: 'user' }, after: { status: 'active' } });
  });

  it('writes one row with no school when the user holds no role yet', async () => {
    const table = new LifecycleTable();
    await expect(recordJoined(table as never, {} as never, T, { userId: 'u1' }, NOW)).resolves.toBe(1);
    expect(joined(table)).toEqual([expect.objectContaining({ subject: { userId: 'u1' } })]);
  });
});
