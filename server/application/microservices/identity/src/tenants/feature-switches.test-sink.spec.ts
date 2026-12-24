import { resolvedSwitches } from './feature-switches';

const TENANT = '11111111-aaaa-4aaa-8aaa-111111111111';

describe('workspace feature switches leave out the test sink switches (#2398)', () => {
  const saved = { flags: process.env.CORE_FLAGS_JSON, base: process.env.ACADEMICS_SERVICE_URL };
  afterEach(() => {
    if (saved.flags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved.flags;
    if (saved.base === undefined) delete process.env.ACADEMICS_SERVICE_URL; else process.env.ACADEMICS_SERVICE_URL = saved.base;
  });

  it('identity never lists acadTestSinkEmail and drops acadTestSinkPush from the academics answer, even when on', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { acadTestSinkEmail: 'on', [`acadTestSinkEmail@tenant:${TENANT}`]: 'on' } });
    process.env.ACADEMICS_SERVICE_URL = 'https://api.example.test/prod';
    const fetchFn = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ switches: { acadTestSinkPush: true, acadLibrary: true } }) });
    const out = await resolvedSwitches(TENANT, 'token', fetchFn as unknown as typeof fetch);
    expect(out).not.toHaveProperty('acadTestSinkEmail');
    expect(out).not.toHaveProperty('acadTestSinkPush');
    expect(out.acadLibrary).toBe(true);
  });
});
