import { runtimeFlags } from './runtime-flags';
import { isTestTenantTag, testSinkActive, testSinkMessages, testSinkRow, TEST_SINK_TTL_SECONDS, type TestSinkRow } from './test-sink';

jest.mock('./runtime-flags', () => ({ runtimeFlags: jest.fn() }));

const T = 'tenant-a';
function flags(map: Record<string, string>): void {
  (runtimeFlags as jest.Mock).mockReturnValue({ forService: jest.fn().mockResolvedValue(map) });
}

describe('test sink (#2398)', () => {
  it('only internal- tags are test tenants', () => {
    expect(isTestTenantTag('internal-dev')).toBe(true);
    expect(isTestTenantTag('internal-dev-rehearsal')).toBe(true);
    for (const tag of ['production', '', undefined, null, 'internal-', 'Internal-dev', 'xinternal-dev', 'internal-dev x']) expect(isTestTenantTag(tag)).toBe(false);
  });

  it('is off unless the flag is on for the tenant, and reads no tag then', async () => {
    flags({});
    const readTag = jest.fn().mockResolvedValue('internal-dev');
    expect(await testSinkActive('acadTestSinkEmail', T, readTag)).toBe(false);
    expect(readTag).not.toHaveBeenCalled();
    flags({ 'acadTestSinkEmail@tenant:other': 'on' });
    expect(await testSinkActive('acadTestSinkEmail', T, readTag)).toBe(false);
    expect(await testSinkActive('acadTestSinkEmail', '', readTag)).toBe(false);
  });

  it('with the flag on, a production or untagged tenant still sends', async () => {
    flags({ acadTestSinkEmail: 'on' });
    expect(await testSinkActive('acadTestSinkEmail', T, async () => 'production')).toBe(false);
    expect(await testSinkActive('acadTestSinkEmail', T, async () => undefined)).toBe(false);
  });

  it('sinks when the flag is on and the tenant is tagged internal-', async () => {
    flags({ [`acadTestSinkPush@tenant:${T}`]: 'on' });
    expect(await testSinkActive('acadTestSinkPush', T, async () => 'internal-dev')).toBe(true);
  });

  it('a tag read that fails throws rather than sending or dropping', async () => {
    flags({ acadTestSinkEmail: 'on' });
    await expect(testSinkActive('acadTestSinkEmail', T, async () => { throw new Error('denied'); })).rejects.toThrow('denied');
  });

  it('rows expire after 72 hours and sort by time', () => {
    const now = new Date('2026-12-23T10:00:00.000Z');
    const row = testSinkRow(T, { channel: 'email', to: 'a@example.com', template: 'invite', ref: 'u1' }, now, 'id1');
    expect(row).toMatchObject({ tenantId: T, entityKey: 'TEST_SINK#2026-12-23T10:00:00.000Z#id1', entityType: 'TEST_SINK', sentAt: now.toISOString() });
    expect(row.ttl).toBe(now.getTime() / 1000 + TEST_SINK_TTL_SECONDS);
  });

  it('reads newest first, filters by time and recipient, drops expired rows', () => {
    const at = (iso: string, to: string): TestSinkRow => testSinkRow(T, { channel: 'email', to, template: 'invite' }, new Date(iso), iso);
    const rows = [at('2026-12-23T08:00:00.000Z', 'a@example.com'), at('2026-12-23T09:00:00.000Z', 'B@example.com'), at('2026-12-19T09:00:00.000Z', 'a@example.com')];
    const now = new Date('2026-12-23T10:00:00.000Z');
    expect(testSinkMessages(rows, { now }).map((m) => m.sentAt)).toEqual(['2026-12-23T09:00:00.000Z', '2026-12-23T08:00:00.000Z']);
    expect(testSinkMessages(rows, { now, to: 'b@example.com' })).toHaveLength(1);
    expect(testSinkMessages(rows, { now, since: '2026-12-23T08:30:00.000Z' })).toHaveLength(1);
    expect(Object.keys(testSinkMessages(rows, { now })[0]).sort()).toEqual(['channel', 'sentAt', 'template', 'to']);
  });
});
