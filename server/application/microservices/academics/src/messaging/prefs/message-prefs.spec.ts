/**
 * #1798 — message preferences and push subscriptions: per user from the
 * verified token, endpoints only on real push services, at most five devices,
 * and the routes 404 until acadMessagePrefs is on.
 */
import { ConflictException, NotFoundException, ServiceUnavailableException, type ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { messagePrefsSchema, pushSubscribeSchema } from '@aibrains/shared-types';
import { MessagePrefsController } from './message-prefs.controller';
import { MessagePrefsFlagGuard } from './message-prefs-flag.guard';
import {
  DEFAULT_MESSAGE_PREFS, MAX_PUSH_SUBSCRIPTIONS, MessagePrefsService, PushEndpointError, endpointHash, isPushEndpoint,
  PUSH_SUBSCRIPTION_RETENTION_DAYS,
} from './message-prefs.service';

const TENANT = 'tenant-a';
const USER = 'user-1';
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

  it('saves the whole object for that user and reads it back, dropping duplicate categories', async () => {
    const { ddb, rows } = fakeDdb();
    const svc = new MessagePrefsService(ddb as never);
    const saved = await svc.put(TENANT, USER, { push: false, quietHours: { start: '21:00', end: '06:30' }, mutedCategories: ['billing', 'billing', 'notice'] });
    expect(saved.mutedCategories).toEqual(['billing', 'notice']);
    expect(rows.has(`${TENANT}|MSG_PREFS#${USER}`)).toBe(true);
    expect(await svc.get(TENANT, USER)).toEqual(saved);
    expect(await svc.get(TENANT, 'user-2')).toEqual(DEFAULT_MESSAGE_PREFS);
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
    await svc.subscribe(TENANT, USER, { endpoint: fcm(1), keys: KEYS }, t0);
    const key = `${TENANT}|PUSH_SUB#${USER}#${endpointHash(fcm(1))}`;
    const row = rows.get(key) as { ttl: number; createdAt: string };
    expect(row.ttl).toBe(Math.floor(t0.getTime() / 1000) + PUSH_SUBSCRIPTION_RETENTION_DAYS * 86_400);
    const t1 = new Date('2026-12-20T10:00:00Z');
    await svc.subscribe(TENANT, USER, { endpoint: fcm(1), keys: KEYS }, t1);
    const again = rows.get(key) as { ttl: number; createdAt: string };
    expect(again.createdAt).toBe(row.createdAt);
    expect(again.ttl).toBeGreaterThan(row.ttl);
    expect(rows.size).toBe(1);
  });

  it('refuses an endpoint that is not a push service, before writing anything', async () => {
    const { ddb, rows } = fakeDdb();
    await expect(new MessagePrefsService(ddb as never).subscribe(TENANT, USER, { endpoint: 'https://evil.example.com/x', keys: KEYS }))
      .rejects.toBeInstanceOf(PushEndpointError);
    expect(rows.size).toBe(0);
  });

  it('allows five devices and refuses a sixth, but still lets an existing one refresh', async () => {
    const { ddb } = fakeDdb();
    const svc = new MessagePrefsService(ddb as never);
    for (let i = 0; i < MAX_PUSH_SUBSCRIPTIONS; i++) await svc.subscribe(TENANT, USER, { endpoint: fcm(i), keys: KEYS });
    await expect(svc.subscribe(TENANT, USER, { endpoint: fcm(99), keys: KEYS })).rejects.toBeInstanceOf(ConflictException);
    await expect(svc.subscribe(TENANT, USER, { endpoint: fcm(0), keys: KEYS })).resolves.toEqual({ subscribed: true });
    await expect(svc.subscribe(TENANT, 'user-2', { endpoint: fcm(99), keys: KEYS })).resolves.toEqual({ subscribed: true });
  });

  it('unsubscribe removes only the caller\'s own subscription and is idempotent', async () => {
    const { ddb, rows } = fakeDdb();
    const svc = new MessagePrefsService(ddb as never);
    await svc.subscribe(TENANT, USER, { endpoint: fcm(1), keys: KEYS });
    await svc.subscribe(TENANT, 'user-2', { endpoint: fcm(1), keys: KEYS });
    await svc.unsubscribe(TENANT, USER, fcm(1));
    await svc.unsubscribe(TENANT, USER, fcm(1));
    expect([...rows.keys()]).toEqual([`${TENANT}|PUSH_SUB#user-2#${endpointHash(fcm(1))}`]);
  });

  it('the subscribe schema wants https and both keys', () => {
    expect(pushSubscribeSchema.safeParse({ endpoint: fcm(1), keys: KEYS }).success).toBe(true);
    expect(pushSubscribeSchema.safeParse({ endpoint: 'http://fcm.googleapis.com/x', keys: KEYS }).success).toBe(false);
    expect(pushSubscribeSchema.safeParse({ endpoint: fcm(1), keys: { p256dh: 'x', auth: 'y' } }).success).toBe(false);
  });

  it('the public key is 503 until it is configured', () => {
    const svc = new MessagePrefsService(fakeDdb().ddb as never);
    expect(() => svc.publicKey({})).toThrow(ServiceUnavailableException);
    expect(svc.publicKey({ VAPID_PUBLIC_KEY: 'BKey' })).toEqual({ publicKey: 'BKey' });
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
