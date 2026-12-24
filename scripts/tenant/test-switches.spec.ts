import { FEATURE_FLAG_KEYS, schoolFeaturesSchema } from '@aibrains/shared-types';
import { ACADEMIC_FLAGS, NEVER_ALL_ON, TEST_TENANTS_ALL_ON_KEY } from '../../server/application/libs/common-utils/src/academic-flags';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { FINANCE_TENANT_FLAGS, OWN_KEY_SWITCHES, READ_WITHOUT_LIST, Refusal, SCHOOL_SWITCHES, TENANT_SWITCHES, assertTestTenant, coveredTenantKeys, offForTenant, parseArgs, run, switchesOff, withFinanceTenantKeysOn, withTenantAllOn } from './test-switches';

const T = '11111111-aaaa-4aaa-8aaa-111111111111';
const OTHER = '22222222-bbbb-4bbb-8bbb-222222222222';

describe('test-switches: which tenants qualify', () => {
  const meta = { name: 'Test School', tenantTag: 'internal-dev' };

  it('accepts an internal-* tenant, in dry run and with the exact name', () => {
    expect(() => assertTestTenant(meta, { execute: false })).not.toThrow();
    expect(() => assertTestTenant(meta, { execute: true, confirmName: 'Test School' })).not.toThrow();
  });

  it.each([
    ['no METADATA row', undefined],
    ['no tag', { name: 'Test School' }],
    ['the production tag', { name: 'Test School', tenantTag: 'production' }],
    ['a tag that only starts like a test tag', { name: 'Test School', tenantTag: 'internal' }],
    ['a tag with other characters', { name: 'Test School', tenantTag: 'internal-Dev' }],
  ])('refuses a tenant with %s, even in dry run', (_label, m) => {
    expect(() => assertTestTenant(m, { execute: false })).toThrow(Refusal);
  });

  it('refuses --execute without the exact tenant name', () => {
    expect(() => assertTestTenant(meta, { execute: true, confirmName: 'test school' })).toThrow(Refusal);
    expect(() => parseArgs(['--execute'])).toThrow('--confirm-name');
  });
});

describe('test-switches: the switches come from what the code declares', () => {
  it('covers every school feature and every tenant feature flag', () => {
    expect(SCHOOL_SWITCHES).toEqual(Object.keys(schoolFeaturesSchema.shape));
    expect(SCHOOL_SWITCHES.length).toBeGreaterThan(0);
    expect(TENANT_SWITCHES).toEqual([...FEATURE_FLAG_KEYS]);
  });

  it('lists only the switches that are not already true', () => {
    expect(switchesOff({ attendance: true, grades: false }, ['attendance', 'grades', 'staffAttendance'])).toEqual(['grades', 'staffAttendance']);
    expect(switchesOff(undefined, ['attendance'])).toEqual(['attendance']);
  });

  it('every service that holds an academic flag is in the default service list', () => {
    const services = new Set(Object.values(ACADEMIC_FLAGS));
    for (const s of services) expect(parseArgs([]).services).toContain(s);
    expect(parseArgs([]).services).toContain('finance');
  });
});

describe('test-switches: the runtime-flag parameter edit', () => {
  it('adds the tenant to the list and keeps every other key as it was', () => {
    const before = { acadRollNumbers: 'warn', [`acadDiary@tenant:${OTHER}`]: 'on', [TEST_TENANTS_ALL_ON_KEY]: OTHER };
    const after = JSON.parse(withTenantAllOn(JSON.stringify(before), T)!);
    expect(after).toEqual({ ...before, [TEST_TENANTS_ALL_ON_KEY]: `${OTHER},${T}` });
  });

  it('starts the list when there is none, and does nothing when the tenant is listed', () => {
    expect(JSON.parse(withTenantAllOn('{}', T)!)).toEqual({ [TEST_TENANTS_ALL_ON_KEY]: T });
    expect(withTenantAllOn(JSON.stringify({ [TEST_TENANTS_ALL_ON_KEY]: `${OTHER}, ${T}` }), T)).toBeUndefined();
  });

  it.each([['not JSON', 'nope'], ['an array', '[]'], ['a list that is not a string', JSON.stringify({ [TEST_TENANTS_ALL_ON_KEY]: [T] })]])(
    'refuses a parameter that is %s',
    (_label, raw) => expect(() => withTenantAllOn(raw, T)).toThrow(Refusal),
  );

  it('refuses to grow the parameter past 4 KB', () => {
    expect(() => withTenantAllOn(JSON.stringify({ filler: 'x'.repeat(4060) }), T)).toThrow(Refusal);
  });
});

describe('test-switches: the finance parameter gets tenant keys, not the list', () => {
  it('names every finance service flag', () => {
    const src = readFileSync(resolve(__dirname, '../../server/application/microservices/finance/src/common/flags/finance-flags.ts'), 'utf8');
    const declared = /FINANCE_FLAGS = \[([^\]]*)\]/.exec(src)?.[1].match(/'([^']+)'/g)?.map((q) => q.slice(1, -1));
    expect(declared).toEqual([...FINANCE_TENANT_FLAGS]);
  });

  it('sets each finance flag on for the tenant, keeps a key already set, and keeps every other key', () => {
    const raw = JSON.stringify({ finCheques: 'off', [`finCheques@tenant:${T}`]: 'off' });
    const next = JSON.parse(withFinanceTenantKeysOn(raw, T) as string);
    expect(next).toMatchObject({ finCheques: 'off', [`finCheques@tenant:${T}`]: 'off', [`finApprovalsRead@tenant:${T}`]: 'on', [`finHostelProration@tenant:${T}`]: 'on' });
    expect(next[TEST_TENANTS_ALL_ON_KEY]).toBeUndefined();
    expect(withFinanceTenantKeysOn(JSON.stringify(next), T)).toBeUndefined();
  });
});

describe('test-switches: the command', () => {
  const jwtFor = (tenantId: string) => `h.${Buffer.from(JSON.stringify({ 'custom:tenantId': tenantId })).toString('base64url')}.s`;
  function stubs(tag: string | undefined, name = 'Test School') {
    const writes: string[] = [];
    const ddb = { send: jest.fn(async () => ({ Item: tag === undefined ? { name: { S: name } } : { name: { S: name }, tenantTag: { S: tag } } })) };
    const ssm = {
      send: jest.fn(async (cmd: { constructor: { name: string }; input: { Name?: string } }) => {
        if (cmd.constructor.name === 'PutParameterCommand') { writes.push(`ssm:${cmd.input.Name}`); return {}; }
        return { Parameter: { Value: '{}' } };
      }),
    };
    const fetchFn = jest.fn(async (url: string, init?: { method?: string }) => {
      if (init?.method && init.method !== 'GET') writes.push(`http:${init.method}`);
      const body = url.includes('/schools?') ? { items: [{ schoolId: 's1' }], hasMore: false } : { features: {} };
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    });
    return { ddb, ssm, fetchFn, writes };
  }
  const env = (tenantId: string) => ({ EDFORGE_API_BASE: 'https://api.example.test/prod', EDFORGE_JWT: jwtFor(tenantId) });
  const quiet = () => { jest.spyOn(console, 'log').mockImplementation(() => undefined); jest.spyOn(console, 'error').mockImplementation(() => undefined); };
  afterEach(() => jest.restoreAllMocks());

  it.each([['production'], [undefined]])('a %s tenant exits 2 with nothing written, even with --execute and its exact name', async (tag) => {
    quiet();
    const s = stubs(tag);
    expect(await run(['--execute', '--confirm-name', 'Test School'], env(OTHER), s as never)).toBe(2);
    expect(s.writes).toEqual([]);
    expect(s.ssm.send).not.toHaveBeenCalled();
  });

  it('a dry run on a test tenant reads but writes nothing', async () => {
    quiet();
    const s = stubs('internal-dev');
    expect(await run([], env(T), s as never)).toBe(0);
    expect(s.writes).toEqual([]);
  });

  it('--execute on a test tenant with its exact name writes the switches and each service parameter', async () => {
    quiet();
    const s = stubs('internal-dev');
    expect(await run(['--execute', '--confirm-name', 'Test School'], env(T), s as never)).toBe(0);
    expect(s.writes).toEqual(expect.arrayContaining(['http:PATCH', 'ssm:/edforge/core-flags/academics', 'ssm:/edforge/core-flags/identity', 'ssm:/edforge/core-flags/finance']));
  });
});

describe('test-switches: a parameter at the 4 KB limit', () => {
  const jwt = `h.${Buffer.from(JSON.stringify({ 'custom:tenantId': T })).toString('base64url')}.s`;
  const env = { EDFORGE_API_BASE: 'https://api.example.test/prod', EDFORGE_JWT: jwt };
  const covered = Object.entries(ACADEMIC_FLAGS)
    .filter(([k, s]) => s === 'academics' && !NEVER_ALL_ON.has(k) && !READ_WITHOUT_LIST.has(k))
    .slice(0, 40)
    .map(([k]) => `${k}@tenant:${T}`);
  const kept = {
    acadRollNumbers: 'warn',
    [`acadDiary@tenant:${OTHER}`]: 'on',
    [`acadRollCall@tenant:${T}`]: 'off',
    [`acadSmsWallet@tenant:${T}`]: 'on',
    [`acadSchoolSearch@tenant:${T}`]: 'on',
    [`acadGuardianDocuments@tenant:${T}`]: 'on',
  };
  const full = JSON.stringify({ ...Object.fromEntries(covered.filter((k) => !(k in kept)).map((k) => [k, 'on'])), ...kept, filler: 'x'.repeat(1600) });

  function stubs(tier: 'Standard' | 'Advanced' = 'Standard', academics = full) {
    const puts: Array<{ Name: string; Value: string; Tier?: string }> = [];
    const writes: string[] = [];
    const ddb = { send: jest.fn(async () => ({ Item: { name: { S: 'Test School' }, tenantTag: { S: 'internal-dev' } } })) };
    const ssm = {
      send: jest.fn(async (cmd: { constructor: { name: string }; input: { Name: string; Value?: string } }) => {
        if (cmd.constructor.name === 'PutParameterCommand') { puts.push(cmd.input as { Name: string; Value: string }); return {}; }
        if (cmd.constructor.name === 'DescribeParametersCommand') return { Parameters: [{ Tier: tier }] };
        return { Parameter: { Value: cmd.input.Name.endsWith('/academics') ? academics : '{}' } };
      }),
    };
    const fetchFn = jest.fn(async (url: string, init?: { method?: string }) => {
      if (init?.method && init.method !== 'GET') writes.push(init.method);
      const body = url.includes('/schools?') ? { items: [], hasMore: false } : { features: {} };
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    });
    return { ddb, ssm, fetchFn, puts, writes };
  }
  afterEach(() => jest.restoreAllMocks());

  it('refuses by default, naming the parameter and its size, and writes nothing', async () => {
    expect(Buffer.byteLength(full)).toBeGreaterThan(4040);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const s = stubs();
    expect(await run(['--execute', '--confirm-name', 'Test School'], env, s as never)).toBe(2);
    expect(error.mock.calls[0][0]).toContain(`/edforge/core-flags/academics is ${Buffer.byteLength(full)} bytes`);
    expect(error.mock.calls[0][0]).toContain('--replace-tenant-keys');
    expect(error.mock.calls[0][0]).not.toContain(T);
    expect([...s.puts, ...s.writes]).toEqual([]);
  });

  it('with --replace-tenant-keys removes only this tenant\'s redundant keys and lists the tenant', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const s = stubs();
    expect(await run(['--execute', '--confirm-name', 'Test School', '--replace-tenant-keys'], env, s as never)).toBe(0);
    const next = JSON.parse(s.puts.find((p) => p.Name.endsWith('/academics'))!.Value);
    const before = JSON.parse(full);
    const gone = coveredTenantKeys(full, 'academics', T);
    expect(gone.length).toBeGreaterThan(20);
    expect(next).toEqual({ ...ownKeys('academics'), ...Object.fromEntries(Object.entries(before).filter(([k]) => !gone.includes(k))), [TEST_TENANTS_ALL_ON_KEY]: T });
    expect(next).toMatchObject(kept);
  });

  const ownKeys = (service: string) => Object.fromEntries(OWN_KEY_SWITCHES[service].map((k) => [`${k}@tenant:${T}`, 'on']));
  const advanced = JSON.stringify({ filler: 'x'.repeat(5300) });

  it('writes an Advanced parameter past 4 KB and keeps its tier, removing nothing', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const s = stubs('Advanced', advanced);
    expect(await run(['--execute', '--confirm-name', 'Test School'], env, s as never)).toBe(0);
    const put = s.puts.find((p) => p.Name.endsWith('/academics'))!;
    expect(put.Tier).toBe('Advanced');
    expect(JSON.parse(put.Value)).toEqual({ ...JSON.parse(advanced), [TEST_TENANTS_ALL_ON_KEY]: T, ...ownKeys('academics') });
  });

  it('refuses past 8 KB on Advanced and past 4 KB on Standard, and never asks for a higher tier', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const big = stubs('Advanced', JSON.stringify({ filler: 'x'.repeat(8170) }));
    expect(await run(['--execute', '--confirm-name', 'Test School'], env, big as never)).toBe(2);
    expect(error.mock.calls[0][0]).toContain('past the 8192 byte limit');
    const standard = stubs('Standard', advanced);
    expect(await run(['--execute', '--confirm-name', 'Test School'], env, standard as never)).toBe(2);
    expect(error.mock.calls[1][0]).toContain('past the 4096 byte limit');
    expect([...big.puts, ...standard.puts]).toEqual([]);
  });

  it('every own-key switch is a test sink or one the all-on list does not answer, in the service that reads it', () => {
    for (const [service, keys] of Object.entries(OWN_KEY_SWITCHES)) {
      for (const key of keys) {
        expect(NEVER_ALL_ON.has(key) || READ_WITHOUT_LIST.has(key) || /^acadTestSink/.test(key)).toBe(true);
        if (key !== 'acadSchoolSearch') expect((ACADEMIC_FLAGS as Record<string, string>)[key]).toBe(service);
      }
    }
  });

  it('names the switches that are off for the tenant today', () => {
    const raw = JSON.stringify({ acadDiary: 'on', [`acadRollCall@tenant:${T}`]: 'on', [`acadPtm@tenant:${T}`]: 'off', acadPtm: 'on' });
    const off = offForTenant(raw, 'academics', T);
    expect(off).toEqual(expect.arrayContaining(['acadPtm', 'acadNotices']));
    for (const on of ['acadDiary', 'acadRollCall', 'acadSharedContacts', 'acadGuardianDocuments']) expect(off).not.toContain(on);
    expect(offForTenant(JSON.stringify({ [TEST_TENANTS_ALL_ON_KEY]: T }), 'academics', T)).not.toContain('acadNotices');
  });

  it.each([['off'], ['on']])('keeps a search key already %s and adds one only where there is none', async (set) => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const s = stubs('Standard', JSON.stringify({ [`acadSchoolSearch@tenant:${T}`]: set }));
    expect(await run(['--execute', '--confirm-name', 'Test School'], env, s as never)).toBe(0);
    const value = (service: string) => JSON.parse(s.puts.find((p) => p.Name.endsWith(`/${service}`))!.Value);
    expect(value('academics')[`acadSchoolSearch@tenant:${T}`]).toBe(set);
    expect(value('identity')[`acadSchoolSearch@tenant:${T}`]).toBe('on');
  });
});
