/**
 * #1798 — the push channel: who is skipped and why, what is sent to whom, gone
 * devices removed, nothing followed or retried.
 */
import { createECDH } from 'crypto';
import { academicFlagOn } from '@app/common-utils';
import { PUSH_HELD, PushAdapter, PushHeldHandler, pushHeldItem } from './push-adapter';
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

describe('PushAdapter safety alerts', () => {
  const night = { push: true, mutedCategories: ['transport'], quietHours: { start: '21:00', end: '06:30' }, timeZone: 'Asia/Kathmandu' };

  it('go out at once in quiet hours with the category muted, whatever the hold switch says', async () => {
    const { adapter } = build({ prefs: night, subs: [sub(fcm(1))], message: { safetyAlert: true }, now: new Date('2026-12-17T16:00:00Z') });
    expect(await adapter.deliver(target)).toEqual({ status: 'sent' });
  });

  it('still respect push turned off', async () => {
    const { adapter } = build({ prefs: { push: false }, subs: [sub(fcm(1))], message: { safetyAlert: true } });
    expect(await adapter.deliver(target)).toEqual({ status: 'skipped', reason: 'push_off' });
  });
});

describe('PushAdapter contact settings', () => {
  it.each([
    [true, { status: 'skipped', reason: 'contact_restricted' }],
    [false, { status: 'sent' }],
  ])('checks the guardian again at delivery for a note about one child (restricted: %s)', async (contactRestricted, outcome) => {
    const { adapter, ddb } = build({ subs: [sub(fcm(1))], message: { studentId: 's-1' } });
    const read = ddb.getItem.getMockImplementation()!;
    ddb.getItem.mockImplementation(async (c, t, key) => (key.startsWith('STUDENT#') ? { guardians: [{ userId: PARTY.slice('guardian:'.length), contactRestricted }] } as never : read(c, t, key)));
    expect(await adapter.deliver(target)).toEqual(outcome);
  });
});

describe('PushAdapter and a closed child record', () => {
  const userId = PARTY.slice('guardian:'.length);
  it.each([
    ['the note names the child', { studentId: 's-1' }],
    ['an older note carries the child only in its link', { link: '/incidents/i-1?studentId=s-1' }],
  ])('sends nothing to the closed adult when %s', async (_name, message) => {
    const { adapter, ddb, fetchFn } = build({ subs: [sub(fcm(1))], message });
    const read = ddb.getItem.getMockImplementation()!;
    ddb.getItem.mockImplementation(async (c, t, key) => (key.startsWith('STUDENT#') ? { guardians: [{ userId }], recordAccessBlocks: [{ guardianId: 'g-1', userId }] } as never : read(c, t, key)));
    expect(await adapter.deliver(target)).toEqual({ status: 'skipped', reason: 'contact_restricted' });
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it('sends nothing when an old note holds a merged-away id and the surviving record is closed', async () => {
    const { adapter, ddb, fetchFn } = build({ subs: [sub(fcm(1))], message: { studentId: 's-gone' } });
    const read = ddb.getItem.getMockImplementation()!;
    ddb.getItem.mockImplementation(async (c, t, key) => (key === 'STUDENT#s-gone' ? { guardians: [{ userId }], mergedIntoStudentId: 's-kept' } as never
      : key === 'STUDENT#s-kept' ? { guardians: [{ userId }], recordAccessBlocks: [{ guardianId: 'g-1', userId }] } as never : read(c, t, key)));
    expect(await adapter.deliver(target)).toEqual({ status: 'skipped', reason: 'contact_restricted' });
    expect(fetchFn).not.toHaveBeenCalled();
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

describe('PushAdapter lock-screen payload', () => {
  const sentPayload = () => JSON.parse((jest.mocked(webPush.encryptPushPayload).mock.calls.at(-1)![1] as Buffer).toString('utf8'));
  const message = { title: 'A note from school about Leo', body: 'Leo Ortiz was marked absent from Grade 4 this morning.' };

  it('carries fixed words, the link and the tag, never the message\'s title or body', async () => {
    const { adapter } = build({ subs: [sub(fcm(1)), sub(fcm(2))], message });
    expect(await adapter.deliver(target)).toEqual({ status: 'sent' });
    expect(sentPayload()).toEqual({ title: 'Message from school', link: '/transport', tag: SEND });
  });

  it('says what the sender chose from the fixed list', async () => {
    const { adapter } = build({ subs: [sub(fcm(1))], message: { ...message, pushTitle: 'A note from school', link: undefined } });
    expect(await adapter.deliver(target)).toEqual({ status: 'sent' });
    expect(sentPayload()).toEqual({ title: 'A note from school', tag: SEND });
  });

  it('ignores words that are not on the list', async () => {
    const { adapter } = build({ subs: [sub(fcm(1))], message: { ...message, pushTitle: 'About Leo' as never } });
    expect(await adapter.deliver(target)).toEqual({ status: 'sent' });
    expect(JSON.stringify(sentPayload())).not.toContain('Leo');
  });
});

describe('quiet hours hold the push instead of dropping it (#2370, acadPushQuietHold)', () => {
  const quiet = { push: true, quietHours: { start: '21:00', end: '06:30' }, timeZone: 'Asia/Kathmandu' };
  // 16:00Z is 21:45 in Kathmandu; the window ends at 06:30 there, 00:45Z the next day.
  const LATE = new Date('2026-12-17T16:00:00Z');
  const args = (cmd: { input?: Record<string, unknown>; params?: Record<string, unknown> }) => (cmd.input ?? cmd.params) as Record<string, unknown>;

  function held(opts: { prefs?: Record<string, unknown>; now?: Date; putError?: Error; message?: Record<string, unknown> } = {}) {
    const send = jest.fn(async (cmd: { input?: Record<string, unknown>; params?: Record<string, unknown> }) => {
      if (opts.putError && 'Item' in args(cmd)) throw opts.putError;
      return {};
    });
    const message = { category: 'notice', title: 'Winter break', body: 'School closes on Friday.', sendId: SEND, quietHold: true, ...opts.message };
    let prefs: Record<string, unknown> = opts.prefs ?? quiet;
    let now = opts.now ?? LATE;
    const ddb = {
      getSystemClient: () => ({ send }),
      getTableName: () => 'academics',
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.startsWith('MSG_PREFS#') ? prefs : key.startsWith('SYS_MSG#') ? message : null)),
      query: jest.fn(async () => ({ items: [sub(fcm(1))] })),
      deleteItem: jest.fn(async () => undefined),
    };
    const fetchFn = jest.fn(async () => ({ status: 201 }));
    const adapter = new PushAdapter(ddb as never, { get: async () => keys } as never, fetchFn as never, () => now);
    return { adapter, ddb, send, fetchFn, setPrefs: (p: Record<string, unknown>) => { prefs = p; }, setNow: (d: Date) => { now = d; } };
  }

  it('drops it as before when the switch was off at send time (no quietHold on the message)', async () => {
    const { adapter, send, fetchFn } = held({ message: { quietHold: undefined } });
    expect(await adapter.deliver(target)).toEqual({ status: 'skipped', reason: 'quiet_hours' });
    expect(send).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('writes one held-push row due when the window ends, and sends nothing now', async () => {
    const { adapter, send, fetchFn } = held();
    expect(await adapter.deliver(target)).toEqual({ status: 'skipped', reason: 'quiet_hours_held' });
    expect(fetchFn).not.toHaveBeenCalled();
    const put = args(send.mock.calls[0][0]) as { Item: Record<string, unknown>; ConditionExpression: string };
    expect(put.ConditionExpression).toBe('attribute_not_exists(entityKey)');
    expect(put.Item).toMatchObject({ kind: PUSH_HELD, tenantId: TENANT, nextAttemptAt: '2026-12-18T00:45:00.000Z', gsi15sk: '2026-12-18T00:45:00.000Z', payload: { schoolId: SCHOOL, sendRef: `send:${SEND}`, party: PARTY, holds: 1 } });
    expect(put.Item.entityKey).toBe(pushHeldItem(TENANT, { schoolId: SCHOOL, sendRef: `send:${SEND}`, party: PARTY, holds: 1 }, new Date(), LATE).entityKey);
  });

  it('a repeat of the same hold writes nothing new and is not an error', async () => {
    const { adapter } = held({ putError: Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' }) });
    expect(await adapter.deliver(target)).toEqual({ status: 'skipped', reason: 'quiet_hours_held' });
  });

  it('still honours the push switch and muted kinds before holding', async () => {
    expect(await held({ prefs: { ...quiet, push: false } }).adapter.deliver(target)).toEqual({ status: 'skipped', reason: 'push_off' });
    expect(await held({ prefs: { ...quiet, mutedCategories: ['notice'] } }).adapter.deliver(target)).toEqual({ status: 'skipped', reason: 'category_muted' });
  });

  it('the held job sends nothing when a sibling record marked this person while it was held', async () => {
    const h = held({ now: new Date('2026-12-18T00:45:00Z') });
    const login = PARTY.slice('guardian:'.length);
    const query = h.ddb.query.getMockImplementation() as unknown as (...a: unknown[]) => Promise<{ items: unknown[] }>;
    h.ddb.query.mockImplementation((async (...a: unknown[]) => (a[2] === 'STUDENT#'
      ? { items: [{ guardians: [{ userId: login, contactRestricted: false }] }, { guardians: [{ userId: login, contactRestricted: true }] }] }
      : query(...a))) as never);
    const job = new PushHeldHandler(h.ddb as never, h.adapter, () => new Date('2026-12-18T00:45:00Z'));
    const item = pushHeldItem(TENANT, { schoolId: SCHOOL, sendRef: `send:${SEND}`, party: PARTY, holds: 1 }, new Date('2026-12-18T00:45:00Z'), LATE);
    expect(await job.handle(item)).toEqual({ status: 'skipped', reason: 'contact_restricted' });
    expect(h.fetchFn).not.toHaveBeenCalled();
  });

  it('the held job sends it when the window has ended and records the outcome on the delivery record', async () => {
    const h = held({ now: new Date('2026-12-18T00:45:00Z') });
    const job = new PushHeldHandler(h.ddb as never, h.adapter, () => new Date('2026-12-18T00:45:00Z'));
    const item = pushHeldItem(TENANT, { schoolId: SCHOOL, sendRef: `send:${SEND}`, party: PARTY, holds: 1 }, new Date('2026-12-18T00:45:00Z'), LATE);
    expect(await job.handle(item)).toEqual({ status: 'sent' });
    expect(h.fetchFn).toHaveBeenCalledTimes(1);
    const update = args(h.send.mock.calls.at(-1)![0]) as { Key: Record<string, string>; UpdateExpression: string; ExpressionAttributeValues: Record<string, unknown> };
    expect(update.Key.entityKey).toContain(`send:${SEND}`);
    expect(update.UpdateExpression).toBe('SET outcomes.#push = :o');
    expect(update.ExpressionAttributeValues[':o']).toMatchObject({ status: 'sent' });
  });

  it('the held job re-checks: push turned off meanwhile is skipped; a moved window holds once more, then drops', async () => {
    const h = held({ now: new Date('2026-12-18T00:45:00Z'), prefs: { push: false } });
    const job = new PushHeldHandler(h.ddb as never, h.adapter);
    const item = (holds: number) => pushHeldItem(TENANT, { schoolId: SCHOOL, sendRef: `send:${SEND}`, party: PARTY, holds }, LATE, LATE);
    expect(await job.handle(item(1))).toEqual({ status: 'skipped', reason: 'push_off' });
    h.setPrefs(quiet);
    h.setNow(LATE);
    expect(await job.handle(item(1))).toEqual({ status: 'skipped', reason: 'quiet_hours_held' });
    expect(await job.handle(item(2))).toEqual({ status: 'skipped', reason: 'quiet_hours' });
    expect(h.fetchFn).not.toHaveBeenCalled();
  });

  describe('a time-critical push (bus or same-day attendance alert) is never held', () => {
    it.each(['transport', 'attendance'])('a %s alert in quiet hours goes out at once and writes no held-push row', async (category) => {
      const { adapter, send, fetchFn } = held({ message: { category } });
      expect(await adapter.deliver(target)).toEqual({ status: 'sent' });
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
    });

    it('a sender can mark another kind time-critical, or a bus note not time-critical', async () => {
      const urgent = held({ message: { category: 'general', timeCritical: true } });
      expect(await urgent.adapter.deliver(target)).toEqual({ status: 'sent' });
      expect(urgent.send).not.toHaveBeenCalled();
      const calm = held({ message: { category: 'transport', timeCritical: false } });
      expect(await calm.adapter.deliver(target)).toEqual({ status: 'skipped', reason: 'quiet_hours_held' });
    });

    it('with the switch off at send time it is dropped in quiet hours, as today', async () => {
      const { adapter, send, fetchFn } = held({ message: { category: 'transport', quietHold: undefined } });
      expect(await adapter.deliver(target)).toEqual({ status: 'skipped', reason: 'quiet_hours' });
      expect(send).not.toHaveBeenCalled();
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('still honours the push switch and muted kinds', async () => {
      expect(await held({ message: { category: 'transport' }, prefs: { ...quiet, push: false } }).adapter.deliver(target)).toEqual({ status: 'skipped', reason: 'push_off' });
      expect(await held({ message: { category: 'transport' }, prefs: { ...quiet, mutedCategories: ['transport'] } }).adapter.deliver(target)).toEqual({ status: 'skipped', reason: 'category_muted' });
    });

    it('a held-push row for a time-critical message (none is ever written) sends at once rather than holding again', async () => {
      const h = held({ message: { category: 'transport' } });
      const job = new PushHeldHandler(h.ddb as never, h.adapter, () => LATE);
      expect(await job.handle(pushHeldItem(TENANT, { schoolId: SCHOOL, sendRef: `send:${SEND}`, party: PARTY, holds: 1 }, LATE, LATE))).toEqual({ status: 'sent' });
      expect(h.send.mock.calls.filter((c) => 'Item' in args(c[0]))).toEqual([]);
    });
  });

  describe('a push past its staleAfter is dropped, not sent late', () => {
    it('outside quiet hours', async () => {
      const { adapter, fetchFn } = build({ subs: [sub(fcm(1))], message: { staleAfter: '2026-12-17T07:59:59.000Z' } });
      expect(await adapter.deliver(target)).toEqual({ status: 'skipped', reason: 'stale' });
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('a time-critical alert already out of date in quiet hours is neither sent nor held', async () => {
      const { adapter, send, fetchFn } = held({ message: { category: 'transport', staleAfter: '2026-12-17T15:30:00.000Z' } });
      expect(await adapter.deliver(target)).toEqual({ status: 'skipped', reason: 'stale' });
      expect(fetchFn).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });

    it('a held push that went out of date while held is dropped when the window ends', async () => {
      const h = held({ now: new Date('2026-12-18T00:45:00Z'), message: { staleAfter: '2026-12-17T23:00:00.000Z' } });
      const job = new PushHeldHandler(h.ddb as never, h.adapter, () => new Date('2026-12-18T00:45:00Z'));
      expect(await job.handle(pushHeldItem(TENANT, { schoolId: SCHOOL, sendRef: `send:${SEND}`, party: PARTY, holds: 1 }, LATE, LATE))).toEqual({ status: 'skipped', reason: 'stale' });
      expect(h.fetchFn).not.toHaveBeenCalled();
    });

    it('still in date, it is sent', async () => {
      const { adapter } = build({ subs: [sub(fcm(1))], message: { staleAfter: '2026-12-17T08:30:00.000Z' } });
      expect(await adapter.deliver(target)).toEqual({ status: 'sent' });
    });
  });

  it('a malformed held-push row is skipped, not retried', async () => {
    const h = held();
    const job = new PushHeldHandler(h.ddb as never, h.adapter);
    expect(await job.handle({ ...pushHeldItem(TENANT, { schoolId: SCHOOL, sendRef: `send:${SEND}`, party: PARTY, holds: 1 }, LATE, LATE), payload: {} })).toEqual({ status: 'skipped', reason: 'malformed' });
  });
});
