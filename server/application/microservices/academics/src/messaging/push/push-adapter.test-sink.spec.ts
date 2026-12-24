/** #2398 — on a test tenant with acadTestSinkPush on, a push is written to the test sink and never sent. */
import { createECDH } from 'crypto';
import { testSinkActive } from '@app/common-utils';
import { PushAdapter } from './push-adapter';
import { generateVapidKeyPair } from './web-push';
import { endpointHash } from '../prefs/message-prefs.service';

jest.mock('@app/common-utils', () => ({ ...jest.requireActual('@app/common-utils'), testSinkActive: jest.fn() }));

const TENANT = 'tenant-a';
const SEND = 'b'.repeat(32);
const PARTY = 'staff:22222222-2222-4222-8222-222222222222';
const target = { tenantId: TENANT, schoolId: '33333333-0000-4000-8000-000000000001', sendRef: `send:${SEND}`, party: PARTY };
const endpoint = 'https://fcm.googleapis.com/fcm/send/device-1';

function build(tag: string | undefined) {
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  const subs = [{ tenantId: TENANT, entityKey: `PUSH_SUB#${PARTY}#${endpointHash(endpoint)}`, entityType: 'PUSH_SUB', party: PARTY, endpoint, p256dh: ua.getPublicKey().toString('base64url'), auth: 'a'.repeat(22) }];
  const message = { category: 'transport', title: 'Bus 4 is late', body: 'About 10 minutes', sendId: SEND };
  const ddb = {
    getSystemClient: () => ({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.startsWith('SYS_MSG#') ? message : null)),
    query: jest.fn(async () => ({ items: subs })),
    deleteItem: jest.fn(async () => undefined),
    putItem: jest.fn(async () => undefined),
  };
  const fetchFn = jest.fn(async () => ({ status: 201 }));
  const tenantTag = jest.fn(async () => tag);
  const now = new Date('2026-12-23T08:00:00Z');
  const adapter = new PushAdapter(ddb as never, { get: async () => generateVapidKeyPair() } as never, fetchFn as never, () => now, tenantTag);
  return { adapter, ddb, fetchFn, tenantTag };
}

describe('PushAdapter and the test sink (#2398)', () => {
  beforeEach(() => (testSinkActive as jest.Mock).mockReset());

  it('records the push in the sink, sends nothing and reports it sent', async () => {
    (testSinkActive as jest.Mock).mockImplementation(async (_f: string, _t: string, readTag: () => Promise<string>) => (await readTag()) === 'internal-dev');
    const { adapter, ddb, fetchFn } = build('internal-dev');
    expect(await adapter.deliver(target)).toEqual({ status: 'sent' });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(testSinkActive).toHaveBeenCalledWith('acadTestSinkPush', TENANT, expect.any(Function));
    expect(ddb.putItem).toHaveBeenCalledWith({}, expect.objectContaining({
      tenantId: TENANT, entityType: 'TEST_SINK', channel: 'push', to: PARTY, template: 'transport', ref: SEND, subject: 'Bus 4 is late', devices: 1, sentAt: '2026-12-23T08:00:00.000Z',
    }));
  });

  it('sends as before when the sink is not active', async () => {
    (testSinkActive as jest.Mock).mockResolvedValue(false);
    const { adapter, ddb, fetchFn } = build('production');
    expect(await adapter.deliver(target)).toEqual({ status: 'sent' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(ddb.putItem).not.toHaveBeenCalled();
  });

  it('a tag read that fails fails the delivery: nothing sent, nothing recorded', async () => {
    (testSinkActive as jest.Mock).mockRejectedValue(new Error('denied'));
    const { adapter, ddb, fetchFn } = build('internal-dev');
    await expect(adapter.deliver(target)).rejects.toThrow('denied');
    expect(fetchFn).not.toHaveBeenCalled();
    expect(ddb.putItem).not.toHaveBeenCalled();
  });

  it('with the real gate and the flag on, a tag reader that throws fails the delivery: nothing sent, nothing recorded', async () => {
    const actual = jest.requireActual('@app/common-utils') as typeof import('@app/common-utils');
    (testSinkActive as jest.Mock).mockImplementation(actual.testSinkActive);
    const saved = process.env.CORE_FLAGS_JSON;
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { [`acadTestSinkPush@tenant:${TENANT}`]: 'on' } });
    try {
      const { adapter, ddb, fetchFn, tenantTag } = build('internal-dev');
      tenantTag.mockRejectedValue(new Error('metadata unreadable'));
      await expect(adapter.deliver(target)).rejects.toThrow('metadata unreadable');
      expect(tenantTag).toHaveBeenCalled();
      expect(fetchFn).not.toHaveBeenCalled();
      expect(ddb.putItem).not.toHaveBeenCalled();
    } finally {
      if (saved === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved;
    }
  });

  it('by default (no tag reader) a tenant never sinks', async () => {
    (testSinkActive as jest.Mock).mockImplementation(async (_f: string, _t: string, readTag: () => Promise<string | undefined>) => (await readTag()) === 'internal-dev');
    const ddb = { getSystemClient: () => ({}), getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.startsWith('SYS_MSG#') ? { category: 'transport', title: 't', body: 'b', sendId: SEND } : null)), query: jest.fn(async () => ({ items: [] })), deleteItem: jest.fn(), putItem: jest.fn() };
    const adapter = new PushAdapter(ddb as never, { get: async () => null } as never);
    expect(await adapter.deliver(target)).toEqual({ status: 'skipped', reason: 'no_subscription' });
    expect(ddb.putItem).not.toHaveBeenCalled();
  });
});
