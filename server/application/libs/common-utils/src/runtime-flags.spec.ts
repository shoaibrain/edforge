import { GetParameterCommand } from '@aws-sdk/client-ssm';
import { RuntimeFlags } from './runtime-flags';

function notFound() {
  return Object.assign(new Error('not found'), { name: 'ParameterNotFound' });
}

function setup(responses: Array<string | Error | undefined>, env: NodeJS.ProcessEnv = {}) {
  let t = 1_000;
  const calls: string[] = [];
  const send = jest.fn(async (cmd: GetParameterCommand) => {
    calls.push(cmd.input.Name as string);
    const next = responses.length > 1 ? responses.shift() : responses[0];
    if (next instanceof Error) throw next;
    return { Parameter: next === undefined ? undefined : { Value: next } };
  });
  const flags = new RuntimeFlags({ client: { send } as never, ttlMs: 60_000, now: () => t, env });
  return { flags, send, calls, advance: (ms: number) => (t += ms) };
}

describe('RuntimeFlags', () => {
  it('reads a flag from <prefix>/<service>', async () => {
    const { flags, calls } = setup(['{"familiesStaffOnly":"warn"}']);
    await expect(flags.get('academics', 'familiesStaffOnly')).resolves.toBe('warn');
    expect(calls).toEqual(['/edforge/core-flags/academics']);
  });

  it('a missing parameter reads as off (the old behaviour)', async () => {
    const { flags } = setup([notFound()]);
    await expect(flags.get('academics', 'familiesStaffOnly')).resolves.toBe('off');
  });

  it('a missing key reads as the default', async () => {
    const { flags } = setup(['{"other":"enforce"}']);
    await expect(flags.get('identity', 'roleReadScope')).resolves.toBe('off');
    await expect(flags.get('identity', 'roleReadScope', 'inline')).resolves.toBe('inline');
  });

  it.each([['not json'], ['[]'], ['"warn"'], ['null']])('a malformed value (%s) reads as off', async (raw) => {
    const { flags } = setup([raw]);
    await expect(flags.get('identity', 'roleReadScope')).resolves.toBe('off');
  });

  it('ignores non-string modes', async () => {
    const { flags } = setup(['{"a":true,"b":"on"}']);
    await expect(flags.get('identity', 'a')).resolves.toBe('off');
    await expect(flags.get('identity', 'b')).resolves.toBe('on');
  });

  it('caches for the TTL, then re-reads', async () => {
    const { flags, send, advance } = setup(['{"x":"warn"}', '{"x":"enforce"}']);
    await expect(flags.get('identity', 'x')).resolves.toBe('warn');
    advance(59_000);
    await expect(flags.get('identity', 'x')).resolves.toBe('warn');
    expect(send).toHaveBeenCalledTimes(1);
    advance(2_000);
    await expect(flags.get('identity', 'x')).resolves.toBe('enforce');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('keeps the last good value when SSM fails, and caches the failure', async () => {
    const { flags, send, advance } = setup(['{"x":"enforce"}', Object.assign(new Error('boom'), { name: 'ThrottlingException' })]);
    await expect(flags.get('identity', 'x')).resolves.toBe('enforce');
    advance(61_000);
    await expect(flags.get('identity', 'x')).resolves.toBe('enforce');
    await expect(flags.get('identity', 'x')).resolves.toBe('enforce');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('with no good value, an SSM failure reads as off', async () => {
    const { flags } = setup([Object.assign(new Error('denied'), { name: 'AccessDeniedException' })]);
    await expect(flags.get('identity', 'x')).resolves.toBe('off');
  });

  it('forServiceKnown: undefined until a read succeeds; then the last good value through a failed refresh', async () => {
    const boom = () => Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
    const { flags, advance } = setup([boom(), '{"x":"off"}', boom()]);
    await expect(flags.forServiceKnown('finance')).resolves.toBeUndefined();
    advance(61_000);
    await expect(flags.forServiceKnown('finance')).resolves.toEqual({ x: 'off' });
    advance(61_000);
    await expect(flags.forServiceKnown('finance')).resolves.toEqual({ x: 'off' });
  });

  it('forServiceKnown: a missing parameter is a good read of no keys; CORE_FLAGS_JSON is always known', async () => {
    await expect(setup([notFound()]).flags.forServiceKnown('finance')).resolves.toEqual({});
    await expect(setup([new Error('x')], { CORE_FLAGS_JSON: '{"finance":{"a":"on"}}' }).flags.forServiceKnown('finance')).resolves.toEqual({ a: 'on' });
  });

  it('shares one in-flight read between concurrent callers', async () => {
    const { flags, send } = setup(['{"x":"warn"}']);
    await Promise.all([flags.get('identity', 'x'), flags.get('identity', 'x'), flags.get('identity', 'y')]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps services separate', async () => {
    const { flags, calls } = setup(['{"x":"warn"}']);
    await flags.get('identity', 'x');
    await flags.get('academics', 'x');
    expect(calls).toEqual(['/edforge/core-flags/identity', '/edforge/core-flags/academics']);
  });

  it('CORE_FLAGS_JSON replaces SSM (local runs and integration tests)', async () => {
    const { flags, send } = setup(['{"x":"warn"}'], { CORE_FLAGS_JSON: '{"academics":{"familiesStaffOnly":"enforce"}}' });
    await expect(flags.get('academics', 'familiesStaffOnly')).resolves.toBe('enforce');
    await expect(flags.get('identity', 'x')).resolves.toBe('off');
    expect(send).not.toHaveBeenCalled();
  });

  it('a malformed CORE_FLAGS_JSON reads as off', async () => {
    const { flags } = setup([], { CORE_FLAGS_JSON: '{' });
    await expect(flags.get('academics', 'x')).resolves.toBe('off');
  });

  it('honours CORE_FLAGS_PARAM_PREFIX', async () => {
    const { flags, calls } = setup(['{}'], { CORE_FLAGS_PARAM_PREFIX: '/custom/flags/' });
    await flags.get('finance', 'x');
    expect(calls).toEqual(['/custom/flags/finance']);
  });
});
