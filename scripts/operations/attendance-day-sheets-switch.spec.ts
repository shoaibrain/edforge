import { daySheets, type Deps } from './attendance-day-sheets-switch';
import * as sheets from './attendance-day-sheets';

const TENANT = '11111111-1111-4111-8111-111111111111';
const KEY = `acadAttendanceDaySheets@tenant:${TENANT}`;

/** `reports` answers each pass over the one school, in order. */
function build(reports: Array<sheets.DayClass>, flags: Record<string, string> = {}) {
  let value = JSON.stringify(flags);
  const states: string[] = [];
  const lines: string[] = [];
  const run = jest.spyOn(sheets, 'run').mockImplementation(async (_doc, args) => {
    const cls = reports.shift()!;
    return { dates: [{ date: '2026-12-01', cls }], stored: args.apply && cls === 'MISSING' ? 1 : 0 };
  });
  const deps: Deps = {
    doc: { send: jest.fn(async () => ({ Items: [{ entityKey: 'SCHOOL#s1' }, { entityKey: 'SCHOOL#s1#OTHER#x' }] })) } as never,
    ssm: {
      send: jest.fn(async (c: { constructor: { name: string }; input: { Value?: string } }) => {
        if (c.constructor.name !== 'PutParameterCommand') return { Parameter: { Value: value } };
        value = c.input.Value!;
        states.push(JSON.parse(value)[KEY]);
        return {};
      }) as never,
    },
    tenant: TENANT, region: 'ap-south-1', log: (l) => lines.push(l), wait: jest.fn(async () => undefined),
  };
  return { deps, states, lines, run };
}

describe('attendance-day-sheets-switch', () => {
  afterEach(() => jest.restoreAllMocks());

  it('preview writes neither attendance days nor the switch', async () => {
    const t = build(['MISSING', 'MISSING']);
    await daySheets(t.deps, 'preview');
    expect(t.states).toEqual([]);
    expect(t.run.mock.calls.every(([, args]) => !args.apply)).toBe(true);
  });

  it('prints pass or fail only, never how many schools or days', async () => {
    const t = build(['MISSING', 'MISSING']);
    await daySheets(t.deps, 'preview');
    const output = t.lines.join('\n');
    expect(output).toContain('compare: fail, some days not ready');
    expect(output.replace(/switch now:.*\n/, '')).not.toMatch(/\d|schools|MISSING/);
  });

  it('switches on after a clean fill and compare, and compares again', async () => {
    const t = build(['MISSING', 'MATCH', 'MATCH']);
    await daySheets(t.deps, 'on');
    expect(t.states).toEqual(['on']);
    expect(t.run).toHaveBeenCalledTimes(3);
    expect(t.lines.join('\n')).not.toContain(TENANT);
  });

  it.each(['DIFFERENT', 'TOO_NEW', 'TOO_LARGE'] as const)('leaves the switch alone when the compare says %s', async (cls) => {
    const t = build(['MISSING', cls]);
    await expect(daySheets(t.deps, 'on')).rejects.toThrow('STOPPED');
    expect(t.states).toEqual([]);
  });

  it('switches back off when the compare after switching is not clean, or fails', async () => {
    const t = build(['MATCH', 'MATCH', 'DIFFERENT']);
    await expect(daySheets(t.deps, 'on')).rejects.toThrow('off again');
    expect(t.states).toEqual(['on', 'off']);

    const broken = build(['MATCH', 'MATCH']);
    broken.deps.wait = async () => { throw new Error('boom'); };
    await expect(daySheets(broken.deps, 'on')).rejects.toThrow('boom');
    expect(broken.states).toEqual(['on', 'off']);
  });

  it('off only writes the switch', async () => {
    const t = build([], { [KEY]: 'on' });
    await daySheets(t.deps, 'off');
    expect(t.states).toEqual(['off']);
    expect(t.run).not.toHaveBeenCalled();
  });
});
