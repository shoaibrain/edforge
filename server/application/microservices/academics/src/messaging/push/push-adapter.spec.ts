/**
 * #1798 — the push channel: who is skipped and why, what is sent to whom, gone
 * devices removed, nothing followed or retried.
 */
import { createECDH } from 'crypto';
import { academicFlagOn } from '@app/common-utils';
import { PushAdapter } from './push-adapter';
import * as webPush from './web-push';
import { generateVapidKeyPair } from './web-push';

jest.mock('@app/common-utils', () => ({ ...jest.requireActual('@app/common-utils'), academicFlagOn: jest.fn(async () => false) }));
jest.mock('./web-push', () => {
  const actual = jest.requireActual('./web-push');
  return { ...actual, encryptPushPayload: jest.fn(actual.encryptPushPayload) };
});
import { endpointHash } from '../prefs/message-prefs.service';

const TENANT = 'tenant-a';
const SCHOOL = '33333333-0000-4000-8000-000000000001';
const SEND = 'a'.repeat(32);
const PARTY = 'guardian:11111111-1111-4111-8111-111111111111';
const target = { tenantId: TENANT, schoolId: SCHOOL, sendRef: `send:${SEND}`, party: PARTY };
const keys = generateVapidKeyPair();
const fcm = (n: number) => `https://fcm.googleapis.com/fcm/send/device-${n}`;

function sub(endpoint: string) {
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  return { tenantId: TENANT, entityKey: `PUSH_SUB#${PARTY}#${endpointHash(endpoint)}`, entityType: 'PUSH_SUB', party: PARTY, endpoint, p256dh: ua.getPublicKey().toString('base64url'), auth: 'a'.repeat(22) };
}

function build(opts: { prefs?: Record<string, unknown>; subs?: ReturnType<typeof sub>[]; message?: Record<string, unknown> | null; status?: number | ((url: string) => number); keyPair?: typeof keys | null; now?: Date } = {}) {
  const message = opts.message === null ? null : { tenantId: TENANT, category: 'transport', title: 'Bus 4 is late', body: 'About 10 minutes', sendId: SEND, link: '/transport', ...opts.message };
  const ddb = {
    getSystemClient: () => ({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.startsWith('MSG_PREFS#') ? (opts.prefs ?? null) : key.startsWith('SYS_MSG#') ? message : null)),
    query: jest.fn(async () => ({ items: opts.subs ?? [] })),
    deleteItem: jest.fn(async () => undefined),
  };
  const fetchFn = jest.fn(async (url: string) => ({ status: typeof opts.status === 'function' ? opts.status(url) : (opts.status ?? 201) }));
  const store = { get: jest.fn(async () => (opts.keyPair === undefined ? keys : opts.keyPair)) };
  return { adapter: new PushAdapter(ddb as never, store as never, fetchFn as never, () => opts.now ?? new Date('2026-12-17T08:00:00Z')), ddb, fetchFn, store };
}

describe('PushAdapter skips, never sends, when', () => {
  it('the send is not a system message', async () => {
    const { adapter, fetchFn } = build({ subs: [sub(fcm(1))] });
    expect(await adapter.deliver({ ...target, sendRef: 'conv:t1:1' })).toEqual({ status: 'skipped', reason: 'not_a_system_message' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each([
    ['the person turned push off', { prefs: { push: false } }, 'push_off'],
    ['the category is muted', { prefs: { push: true, mutedCategories: ['transport'] } }, 'category_muted'],
    ['it is quiet hours in the saved time zone', { prefs: { push: true, quietHours: { start: '21:00', end: '06:30' }, timeZone: 'Asia/Kathmandu' }, now: new Date('2026-12-17T16:00:00Z') }, 'quiet_hours'],
    ['the message row is gone', { message: null }, 'message_missing'],
    ['the person has no device', { subs: [] }, 'no_subscription'],
    ['the platform key pair is not created', { keyPair: null }, 'push_not_configured'],
  ] as const)('%s', async (_name, opts, reason) => {
    const { adapter, fetchFn } = build({ subs: [sub(fcm(1))], ...(opts as object) });
    expect(await adapter.deliver(target)).toEqual({ status: 'skipped', reason });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('a person with no saved preferences gets the defaults: push on', async () => {
    const { adapter, fetchFn } = build({ subs: [sub(fcm(1))] });
    expect(await adapter.deliver(target)).toEqual({ status: 'sent' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe('PushAdapter sending', () => {
  it('sends one encrypted, VAPID-signed push per device, never following a redirect', async () => {
    const { adapter, fetchFn } = build({ subs: [sub(fcm(1)), sub(fcm(2))] });
    expect(await adapter.deliver(target)).toEqual({ status: 'sent' });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, { headers: Record<string, string>; body: Buffer; redirect: string }];
    expect(url).toBe(fcm(1));
    expect(init.redirect).toBe('manual');
    expect(init.headers['Content-Encoding']).toBe('aes128gcm');
    expect(init.headers.Authorization).toMatch(/^vapid t=.+, k=.+$/);
    expect(init.headers.TTL).toBe(String(6 * 3600));
    expect(Buffer.isBuffer(init.body)).toBe(true);
    expect(init.body.toString('utf8')).not.toContain('Bus 4');
  });

  it('is quiet-hours aware only inside the window', async () => {
    const prefs = { push: true, quietHours: { start: '21:00', end: '06:30' }, timeZone: 'Asia/Kathmandu' };
    const { adapter } = build({ subs: [sub(fcm(1))], prefs, now: new Date('2026-12-17T08:00:00Z') });
    expect(await adapter.deliver(target)).toEqual({ status: 'sent' });
  });

  it('removes a device whose push service says it is gone (404, 410) and reports sent if another got it', async () => {
    const gone = sub(fcm(1));
    const { adapter, ddb } = build({ subs: [gone, sub(fcm(2))], status: (url) => (url === fcm(1) ? 410 : 201) });
    expect(await adapter.deliver(target)).toEqual({ status: 'sent' });
    expect(ddb.deleteItem).toHaveBeenCalledWith({}, TENANT, gone.entityKey);
  });

  it('records a failure, with the status, when no device accepted; and does not delete on a server error', async () => {
    const { adapter, ddb } = build({ subs: [sub(fcm(1))], status: 503 });
    expect(await adapter.deliver(target)).toEqual({ status: 'failed', reason: 'push_http_503' });
    expect(ddb.deleteItem).not.toHaveBeenCalled();
  });

  it('treats a redirect answer as a failure, not a place to go', async () => {
    const { adapter, fetchFn } = build({ subs: [sub(fcm(1))], status: 302 });
    expect(await adapter.deliver(target)).toEqual({ status: 'failed', reason: 'push_http_302' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('never calls a stored endpoint that is not a push service, and drops that row', async () => {
    const bad = sub('https://evil.example.com/hook');
    const { adapter, fetchFn, ddb } = build({ subs: [bad] });
    const out = await adapter.deliver(target);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(ddb.deleteItem).toHaveBeenCalledWith({}, TENANT, bad.entityKey);
    expect(out.status).toBe('failed');
  });

  it('a network error or timeout is a failure outcome, not a throw', async () => {
    const { adapter, fetchFn } = build({ subs: [sub(fcm(1))] });
    fetchFn.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'TimeoutError' }));
    expect(await adapter.deliver(target)).toEqual({ status: 'failed', reason: 'push_timeout' });
    fetchFn.mockRejectedValueOnce(new Error('reset'));
    expect(await adapter.deliver(target)).toEqual({ status: 'failed', reason: 'push_error' });
  });
});

describe('PushAdapter lock-screen payload (acadPushTitleOnly)', () => {
  const sentPayload = () => JSON.parse((jest.mocked(webPush.encryptPushPayload).mock.calls.at(-1)![1] as Buffer).toString('utf8'));
  const body = 'Leo Ortiz was marked absent from Grade 4 this morning.';

  beforeEach(() => jest.mocked(academicFlagOn).mockClear());

  it('off: the push carries the body as before', async () => {
    jest.mocked(academicFlagOn).mockResolvedValue(false);
    const { adapter } = build({ subs: [sub(fcm(1))], message: { body } });
    expect(await adapter.deliver(target)).toEqual({ status: 'sent' });
    expect(academicFlagOn).toHaveBeenCalledWith('acadPushTitleOnly', TENANT);
    expect(sentPayload()).toEqual({ title: 'Bus 4 is late', body, link: '/transport', category: 'transport', tag: SEND });
  });

  it('on: the push carries the title, the link and the tag, never the body', async () => {
    jest.mocked(academicFlagOn).mockResolvedValue(true);
    const { adapter } = build({ subs: [sub(fcm(1)), sub(fcm(2))], message: { body } });
    expect(await adapter.deliver(target)).toEqual({ status: 'sent' });
    const payload = sentPayload();
    expect(payload).toEqual({ title: 'Bus 4 is late', link: '/transport', tag: SEND });
    expect(JSON.stringify(payload)).not.toContain('Leo');
  });

  it('on, with no link: only the title and the tag', async () => {
    jest.mocked(academicFlagOn).mockResolvedValue(true);
    const { adapter } = build({ subs: [sub(fcm(1))], message: { body, link: undefined } });
    expect(await adapter.deliver(target)).toEqual({ status: 'sent' });
    expect(sentPayload()).toEqual({ title: 'Bus 4 is late', tag: SEND });
  });

  it('the switch is not read when nothing would be sent', async () => {
    const { adapter } = build({ subs: [] });
    expect(await adapter.deliver(target)).toEqual({ status: 'skipped', reason: 'no_subscription' });
    expect(academicFlagOn).not.toHaveBeenCalled();
  });
});
