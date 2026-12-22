/**
 * CORE-7.B04 (UX-02) — `accessStatus` on the staff DTO: none, invited,
 * active or disabled, from the linked USER row and Cognito's `Enabled`
 * (asked on a single record, cached, and only read from the cache on lists).
 * A directory projection gets none.
 */
import { Logger } from '@nestjs/common';
import { accessStatusOf } from './staff-access-status';
import { CognitoEnabledLookup, StaffAccessService } from './staff-access.service';

const T = 'tenant-1';
const ctx = { tenantId: T, userId: 'admin-1', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;

describe('accessStatusOf (CORE-7.B04)', () => {
  it.each([
    ['no linked user', 'none', null, undefined],
    ['pending, never signed in', 'invited', { status: 'pending' }, undefined],
    ['pending but signed in (LC-10 drift)', 'active', { status: 'pending', lastLoginAt: '2026-10-01T00:00:00.000Z' }, undefined],
    ['active', 'active', { status: 'active' }, undefined],
    ['inactive', 'disabled', { status: 'inactive', lastLoginAt: '2026-10-01T00:00:00.000Z' }, undefined],
    ['suspended', 'disabled', { status: 'suspended' }, undefined],
    ['locked', 'disabled', { status: 'locked' }, undefined],
    ['active in the row, disabled in Cognito', 'disabled', { status: 'active' }, false],
    ['active in the row, enabled in Cognito', 'active', { status: 'active' }, true],
  ] as const)('%s → %s', (_n, expected, user, enabled) => {
    expect(accessStatusOf(user, enabled)).toBe(expected);
  });
});

describe('CognitoEnabledLookup', () => {
  let now = 0;
  const lookup = (send: jest.Mock) => new CognitoEnabledLookup({ send } as never, () => 'pool-1', 60_000, () => now);
  beforeEach(() => { now = 1_000; jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('asks AdminGetUser once, then serves the cache until it expires', async () => {
    const send = jest.fn().mockResolvedValue({ Enabled: false });
    const l = lookup(send);
    expect(l.cached('t1', 'a@example.test')).toBeUndefined();
    await expect(l.enabled('t1', 'a@example.test')).resolves.toBe(false);
    const cmd = send.mock.calls[0][0];
    expect(cmd.type).toBe('AdminGetUserCommand');
    expect(cmd.params).toEqual({ UserPoolId: 'pool-1', Username: 'a@example.test' });
    await l.enabled('t1', 'a@example.test');
    expect(l.cached('t1', 'a@example.test')).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    now += 60_001;
    expect(l.cached('t1', 'a@example.test')).toBeUndefined();
    await l.enabled('t1', 'a@example.test');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('a user Cognito does not have is not enabled; any other failure is unknown and not cached', async () => {
    const send = jest.fn()
      .mockRejectedValueOnce(Object.assign(new Error('gone'), { name: 'UserNotFoundException' }))
      .mockRejectedValueOnce(Object.assign(new Error('slow'), { name: 'TooManyRequestsException' }));
    const l = lookup(send);
    await expect(l.enabled('t1', 'gone@example.test')).resolves.toBe(false);
    await expect(l.enabled('t1', 'busy@example.test')).resolves.toBeUndefined();
    expect(l.cached('t1', 'busy@example.test')).toBeUndefined();
  });

  it('no pool configured: unknown, no call', async () => {
    const send = jest.fn();
    await expect(new CognitoEnabledLookup({ send } as never, () => '').enabled('t1', 'a@example.test')).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('StaffAccessService.withAccess', () => {
  const users: Record<string, Record<string, unknown>> = {
    u1: { userId: 'u1', cognitoUsername: 'u1@example.test', status: 'pending' },
    u2: { userId: 'u2', cognitoUsername: 'u2@example.test', status: 'active', lastLoginAt: '2026-10-01T00:00:00.000Z' },
    u3: { userId: 'u3', cognitoUsername: 'u3@example.test', status: 'active' },
  };
  function build(batchMisses: string[] = []) {
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) =>
        keys.map((k) => k.entityKey.replace('USER#', '')).filter((id) => !batchMisses.includes(id)).map((id) => users[id]).filter(Boolean)),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => users[key.replace('USER#', '')] ?? null),
    };
    const cognito = { cached: jest.fn((_t: string, u: string) => (u === 'u3@example.test' ? false : undefined)), enabled: jest.fn(async () => false) };
    return { svc: new StaffAccessService(ddb as never, cognito as never), ddb, cognito };
  }

  it('a list: one batch read, each record gets its status, Cognito only from the cache; a directory item is left alone', async () => {
    const { svc, ddb, cognito } = build();
    const out = await svc.withAccess([
      { staffId: 's0' }, { staffId: 's1', userId: 'u1' }, { staffId: 's2', userId: 'u2' }, { staffId: 's3', userId: 'u3' },
      { staffId: 's4', userId: 'u1', projection: 'directory' },
    ], ctx);
    expect(out.map((i) => (i as { accessStatus?: string }).accessStatus)).toEqual(['none', 'invited', 'active', 'disabled', undefined]);
    expect(ddb.batchGetItems).toHaveBeenCalledTimes(1);
    expect(ddb.batchGetItems.mock.calls[0][1]).toHaveLength(3);
    expect(cognito.enabled).not.toHaveBeenCalled();
  });

  it('a single record asks Cognito', async () => {
    const { svc, cognito } = build();
    const [item] = await svc.withAccess([{ staffId: 's2', userId: 'u2' }], ctx, { cognito: true });
    expect(cognito.enabled).toHaveBeenCalledWith('tenant-1', 'u2@example.test');
    expect(item.accessStatus).toBe('disabled');
  });

  it('a user the batch did not return is read on its own; a missing user reads none', async () => {
    const { svc, ddb } = build(['u2']);
    const out = await svc.withAccess([{ userId: 'u2' }, { userId: 'ghost' }], ctx);
    expect(out.map((i) => i.accessStatus)).toEqual(['active', 'none']);
    expect(ddb.getItem).toHaveBeenCalledTimes(2);
  });

  it('more than 100 users are read in batches of 100', async () => {
    const { svc, ddb } = build();
    await svc.withAccess(Array.from({ length: 205 }, (_v, i) => ({ userId: `x${i}` })), ctx);
    expect(ddb.batchGetItems.mock.calls.map((c) => c[1].length)).toEqual([100, 100, 5]);
  });
});
