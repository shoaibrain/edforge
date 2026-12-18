/**
 * #1798 — message preferences and push subscriptions: per user from the
 * verified token, endpoints only on real push services, at most five devices,
 * and the routes 404 until acadMessagePrefs is on.
 */
import { BadRequestException, ConflictException, NotFoundException, ServiceUnavailableException, type ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { messagePrefsSchema, pushSubscribeSchema, updateMessagePrefsSchema } from '@aibrains/shared-types';
import { MessagePrefsController } from './message-prefs.controller';
import { MessagePrefsFlagGuard } from './message-prefs-flag.guard';
import {
  DEFAULT_MESSAGE_PREFS, MAX_PUSH_SUBSCRIPTIONS, MessagePrefsService, PushEndpointError, endpointHash, isPushEndpoint,
  PUSH_SUBSCRIPTION_RETENTION_DAYS,
} from './message-prefs.service';

const TENANT = 'tenant-a';
const USER = 'guardian:11111111-1111-4111-8111-111111111111';
const OTHER = 'guardian:22222222-2222-4222-8222-222222222222';
const SCHOOL = '33333333-0000-4000-8000-000000000001';
const KEYS = { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) };
const fcm = (n: number) => `https://fcm.googleapis.com/fcm/send/device-${n}`;

function fakeDdb() {
  const rows = new Map<string, Record<string, unknown>>();
  const k = (t: string, e: string) => `${t}|${e}`;
  const ddb = {
    getSystemClient: () => ({}),
    getItem: jest.fn(async (_c: unknown, t: string, e: string) => rows.get(k(t, e)) ?? null),
    putItem: jest.fn(async (_c: unknown, item: Record<string, unknown>) => { rows.set(k(item.tenantId as string, item.entityKey as string), item); }),
    deleteItem: jest.fn(async (_c: unknown, t: string, e: string) => { rows.delete(k(t, e)); }),
    query: jest.fn(async (_c: unknown, t: string, prefix: string, ..._r: unknown[]) => ({
      items: [...rows.entries()].filter(([key]) => key.startsWith(`${t}|${prefix}`)).map(([, v]) => v),
    })),
  };
  return { ddb, rows };
}

describe('isPushEndpoint', () => {
  it('accepts the browser push services and nothing else', () => {
    for (const ok of [fcm(1), 'https://updates.push.services.mozilla.com/wpush/v2/abc', 'https://web.push.apple.com/Qabc', 'https://wns2-par02p.notify.windows.com/w/?token=x']) {
      expect(isPushEndpoint(ok)).toBe(true);
    }
    for (const bad of ['http://fcm.googleapis.com/x', 'https://evil.example.com/fcm.googleapis.com', 'https://fcm.googleapis.com.evil.example/x',
      'https://169.254.169.254/latest', 'https://fcm.googleapis.com:8443/x', 'https://user:pw@fcm.googleapis.com/x', 'not a url']) {
      expect(isPushEndpoint(bad)).toBe(false);
    }
  });
});

describe('MessagePrefsService preferences', () => {
  it('a person with nothing saved gets the defaults', async () => {
    const { ddb } = fakeDdb();
    expect(await new MessagePrefsService(ddb as never).get(TENANT, USER)).toEqual(DEFAULT_MESSAGE_PREFS);
  });

  it('keeps the time zone only alongside quiet hours', async () => {
    const { ddb, rows } = fakeDdb();
    const svc = new MessagePrefsService(ddb as never);
    await svc.put(TENANT, USER, { push: true, quietHours: { start: '21:00', end: '06:30' }, mutedCategories: [] }, 'Asia/Kathmandu');
    expect((rows.get(`${TENANT}|MSG_PREFS#${USER}`) as { timeZone?: string }).timeZone).toBe('Asia/Kathmandu');
    await svc.put(TENANT, USER, { push: true, quietHours: null, mutedCategories: [] }, 'Asia/Kathmandu');
    expect((rows.get(`${TENANT}|MSG_PREFS#${USER}`) as { timeZone?: string }).timeZone).toBeUndefined();
  });

  it('saves the whole object for that user and reads it back, dropping duplicate categories', async () => {
    const { ddb, rows } = fakeDdb();
    const svc = new MessagePrefsService(ddb as never);
    const saved = await svc.put(TENANT, USER, { push: false, quietHours: { start: '21:00', end: '06:30' }, mutedCategories: ['billing', 'billing', 'notice'] });
    expect(saved.mutedCategories).toEqual(['billing', 'notice']);
    expect(rows.has(`${TENANT}|MSG_PREFS#${USER}`)).toBe(true);
    expect(await svc.get(TENANT, USER)).toEqual(saved);
    expect(await svc.get(TENANT, OTHER)).toEqual(DEFAULT_MESSAGE_PREFS);
    expect(await svc.get('tenant-b', USER)).toEqual(DEFAULT_MESSAGE_PREFS);
  });

  it('the schema refuses bad quiet hours and unknown categories', () => {
    const base = { push: true, quietHours: null, mutedCategories: [] };
    expect(messagePrefsSchema.safeParse(base).success).toBe(true);
    expect(messagePrefsSchema.safeParse({ ...base, quietHours: { start: '25:00', end: '06:00' } }).success).toBe(false);
    expect(messagePrefsSchema.safeParse({ ...base, mutedCategories: ['spam'] }).success).toBe(false);
  });
});

describe('MessagePrefsService push subscriptions', () => {
  it('saves a subscription under the user, with an expiry, and re-subscribing refreshes it', async () => {
    const { ddb, rows } = fakeDdb();
    const svc = new MessagePrefsService(ddb as never);
    const t0 = new Date('2026-12-17T10:00:00Z');
    await svc.subscribe(TENANT, USER, { schoolId: SCHOOL, endpoint: fcm(1), keys: KEYS }, t0);
    const key = `${TENANT}|PUSH_SUB#${USER}#${endpointHash(fcm(1))}`;
    const row = rows.get(key) as { ttl: number; createdAt: string };
    expect(row.ttl).toBe(Math.floor(t0.getTime() / 1000) + PUSH_SUBSCRIPTION_RETENTION_DAYS * 86_400);
    const t1 = new Date('2026-12-20T10:00:00Z');
    await svc.subscribe(TENANT, USER, { schoolId: SCHOOL, endpoint: fcm(1), keys: KEYS }, t1);
    const again = rows.get(key) as { ttl: number; createdAt: string };
    expect(again.createdAt).toBe(row.createdAt);
    expect(again.ttl).toBeGreaterThan(row.ttl);
    expect(rows.size).toBe(1);
  });

  it('refuses an endpoint that is not a push service, before writing anything', async () => {
    const { ddb, rows } = fakeDdb();
    await expect(new MessagePrefsService(ddb as never).subscribe(TENANT, USER, { schoolId: SCHOOL, endpoint: 'https://evil.example.com/x', keys: KEYS }))
      .rejects.toBeInstanceOf(PushEndpointError);
    expect(rows.size).toBe(0);
  });

  it('allows five devices and refuses a sixth, but still lets an existing one refresh', async () => {
    const { ddb } = fakeDdb();
    const svc = new MessagePrefsService(ddb as never);
    for (let i = 0; i < MAX_PUSH_SUBSCRIPTIONS; i++) await svc.subscribe(TENANT, USER, { schoolId: SCHOOL, endpoint: fcm(i), keys: KEYS });
    await expect(svc.subscribe(TENANT, USER, { schoolId: SCHOOL, endpoint: fcm(99), keys: KEYS })).rejects.toBeInstanceOf(ConflictException);
    await expect(svc.subscribe(TENANT, USER, { schoolId: SCHOOL, endpoint: fcm(0), keys: KEYS })).resolves.toEqual({ subscribed: true });
    await expect(svc.subscribe(TENANT, OTHER, { schoolId: SCHOOL, endpoint: fcm(99), keys: KEYS })).resolves.toEqual({ subscribed: true });
  });

  it('unsubscribe removes only the caller\'s own subscription and is idempotent', async () => {
    const { ddb, rows } = fakeDdb();
    const svc = new MessagePrefsService(ddb as never);
    await svc.subscribe(TENANT, USER, { schoolId: SCHOOL, endpoint: fcm(1), keys: KEYS });
    await svc.subscribe(TENANT, OTHER, { schoolId: SCHOOL, endpoint: fcm(1), keys: KEYS });
    await svc.unsubscribe(TENANT, USER, fcm(1));
    await svc.unsubscribe(TENANT, USER, fcm(1));
    expect([...rows.keys()]).toEqual([`${TENANT}|PUSH_SUB#${OTHER}#${endpointHash(fcm(1))}`]);
  });

  it('the subscribe schema wants https and both keys', () => {
    expect(pushSubscribeSchema.safeParse({ schoolId: SCHOOL, endpoint: fcm(1), keys: KEYS }).success).toBe(true);
    expect(pushSubscribeSchema.safeParse({ schoolId: SCHOOL, endpoint: 'http://fcm.googleapis.com/x', keys: KEYS }).success).toBe(false);
    expect(pushSubscribeSchema.safeParse({ endpoint: fcm(1), keys: { p256dh: 'x', auth: 'y' } }).success).toBe(false);
  });

  it('the public key is 503 until the platform key pair exists', async () => {
    const svc = new MessagePrefsService(fakeDdb().ddb as never);
    await expect(svc.publicKey({ get: async () => null })).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(svc.publicKey({ get: async () => ({ publicKey: 'BKey', privateKey: 'secret' }) })).resolves.toEqual({ publicKey: 'BKey' });
  });
});

describe('MessagePrefsFlagGuard (hidden until acadMessagePrefs is on)', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  afterEach(() => {
    if (saved === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = saved;
  });
  const ctx = (user?: { tenantId?: string }) => ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as unknown as ExecutionContext;
  const flags = (value: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: value }); };

  it('404s when off or unset, and without a verified tenant', async () => {
    const guard = new MessagePrefsFlagGuard();
    for (const f of [{}, { acadMessagePrefs: 'off' }, { acadMessagePrefs: 'warn' }]) {
      flags(f);
      await expect(guard.canActivate(ctx({ tenantId: TENANT }))).rejects.toBeInstanceOf(NotFoundException);
    }
    flags({ acadMessagePrefs: 'on' });
    await expect(guard.canActivate(ctx())).rejects.toBeInstanceOf(NotFoundException);
  });

  it('passes when on for the tenant, and only that tenant', async () => {
    flags({ [`acadMessagePrefs@tenant:${TENANT}`]: 'on' });
    await expect(new MessagePrefsFlagGuard().canActivate(ctx({ tenantId: TENANT }))).resolves.toBe(true);
    await expect(new MessagePrefsFlagGuard().canActivate(ctx({ tenantId: 'tenant-b' }))).rejects.toBeInstanceOf(NotFoundException);
  });

  it('the controller applies the sign-in guard, then the flag guard, to every route', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, MessagePrefsController)).toEqual([JwtAuthGuard, MessagePrefsFlagGuard]);
  });
});

describe('MessagePrefsController (the settings are the caller\'s own party, found from the token)', () => {
  const tenant = { tenantId: TENANT, userId: 'u-1', email: 'a@b.c', emailVerified: true, globalRole: 'User', username: 'u' } as never;
  const req = { headers: { authorization: 'Bearer jwt' } } as never;
  function build(party: string | undefined) {
    const prefs = {
      get: jest.fn().mockResolvedValue(DEFAULT_MESSAGE_PREFS),
      put: jest.fn().mockImplementation(async (_t: string, _p: string, v: unknown) => v),
      subscribe: jest.fn().mockResolvedValue({ subscribed: true }),
      unsubscribe: jest.fn().mockResolvedValue({ unsubscribed: true }),
      publicKey: jest.fn(),
    };
    const parties = { party: jest.fn().mockResolvedValue(party) };
    const identity = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
    return { ctrl: new MessagePrefsController(prefs as never, parties as never, identity as never), prefs, parties, identity };
  }

  it('reads and writes the settings of the party the token resolves to at that school', async () => {
    const { ctrl, prefs, parties } = build(USER);
    await ctrl.get({ schoolId: SCHOOL }, tenant, req);
    expect(parties.party).toHaveBeenCalledWith(SCHOOL, expect.objectContaining({ userId: 'u-1', tenantId: TENANT, jwtToken: 'jwt' }));
    expect(prefs.get).toHaveBeenCalledWith(TENANT, USER);
    await ctrl.put({ schoolId: SCHOOL, push: false, quietHours: null, mutedCategories: [] }, tenant, req);
    expect(prefs.put).toHaveBeenCalledWith(TENANT, USER, { push: false, quietHours: null, mutedCategories: [] }, undefined);
    await ctrl.subscribe({ schoolId: SCHOOL, endpoint: fcm(1), keys: KEYS }, tenant, req);
    expect(prefs.subscribe).toHaveBeenCalledWith(TENANT, USER, expect.objectContaining({ endpoint: fcm(1) }));
    await ctrl.unsubscribe({ schoolId: SCHOOL, endpoint: fcm(1) }, tenant, req);
    expect(prefs.unsubscribe).toHaveBeenCalledWith(TENANT, USER, fcm(1));
  });

  it('404s, touching nothing, when the caller has no messaging profile at the school', async () => {
    const { ctrl, prefs } = build(undefined);
    await expect(ctrl.get({ schoolId: SCHOOL }, tenant, req)).rejects.toBeInstanceOf(NotFoundException);
    await expect(ctrl.subscribe({ schoolId: SCHOOL, endpoint: fcm(1), keys: KEYS }, tenant, req)).rejects.toBeInstanceOf(NotFoundException);
    expect(prefs.get).not.toHaveBeenCalled();
    expect(prefs.subscribe).not.toHaveBeenCalled();
  });

  it('quiet hours are saved with the school time zone, and refused with a 503 if it cannot be read', async () => {
    const { ctrl, prefs, identity } = build(USER);
    const quiet = { start: '21:00', end: '06:30' };
    await ctrl.put({ schoolId: SCHOOL, push: true, quietHours: quiet, mutedCategories: [] }, tenant, req);
    expect(prefs.put).toHaveBeenCalledWith(TENANT, USER, { push: true, quietHours: quiet, mutedCategories: [] }, 'Asia/Kathmandu');
    identity.getTenantTimezone.mockResolvedValue(null);
    prefs.put.mockClear();
    await expect(ctrl.put({ schoolId: SCHOOL, push: true, quietHours: quiet, mutedCategories: [] }, tenant, req)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prefs.put).not.toHaveBeenCalled();
  });

  it('a refused endpoint is a 400, and the update schema wants the school', async () => {
    const { ctrl, prefs } = build(USER);
    prefs.subscribe.mockRejectedValue(new PushEndpointError('PUSH_ENDPOINT_NOT_ALLOWED', 'no'));
    await expect(ctrl.subscribe({ schoolId: SCHOOL, endpoint: fcm(1), keys: KEYS }, tenant, req)).rejects.toBeInstanceOf(BadRequestException);
    expect(updateMessagePrefsSchema.safeParse({ push: true, quietHours: null, mutedCategories: [] }).success).toBe(false);
  });
});
