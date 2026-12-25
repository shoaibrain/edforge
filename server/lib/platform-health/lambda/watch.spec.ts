import { runWatch, type WatchDeps } from './watch';

function deps(over: { status?: number | 'throw'; values?: number[] } = {}) {
  const sent: Array<Record<string, any>> = [];
  const queries: Array<Record<string, any>> = [];
  const d: WatchDeps = {
    sns: { send: jest.fn(async (c: any) => { sent.push(c.input); return {}; }) } as any,
    cloudwatch: { send: jest.fn(async (c: any) => { queries.push(c.input); return { MetricDataResults: [{ Label: 'recurring-billing', Values: over.values ?? [] }] }; }) } as any,
    fetch: jest.fn(async () => {
      if (over.status === 'throw') throw new TypeError('unreachable');
      return { status: over.status ?? 200 } as Response;
    }) as unknown as typeof fetch,
    wait: jest.fn(async () => undefined),
    now: () => new Date('2026-01-10T20:10:00Z'),
    env: { UPTIME_URLS: 'https://app.example.test', OPERATOR_TOPIC_ARN: 'arn:topic', ENVIRONMENT_LABEL: 'basic' },
  };
  return { d, sent, queries };
}

describe('operator watch', () => {
  it('stays silent while the site answers, a 404 included', async () => {
    for (const status of [200, 404]) {
      const { d, sent } = deps({ status });
      await runWatch(d, 'site');
      expect(sent).toHaveLength(0);
    }
  });

  it('emails after two failed tries, for a 5xx and for no answer', async () => {
    for (const status of [503, 'throw'] as const) {
      const { d, sent } = deps({ status });
      await runWatch(d, 'site');
      expect(d.fetch).toHaveBeenCalledTimes(2);
      expect(sent[0].Message).toContain('app.example.test');
    }
  });

  it('reads only failed windows, for the previous full hour', async () => {
    const { d, sent, queries } = deps({ values: [] });
    await runWatch(d, 'jobs');
    expect(queries[0].StartTime).toEqual(new Date('2026-01-10T19:00:00Z'));
    expect(queries[0].EndTime).toEqual(new Date('2026-01-10T20:00:00Z'));
    expect(queries[0].MetricDataQueries[0].MetricStat.Metric.Dimensions).toContainEqual({ Name: 'Reason', Value: 'failed' });
    expect(sent).toHaveLength(0);
  });

  it('emails a failed finance job', async () => {
    const { d, sent } = deps({ values: [1] });
    await runWatch(d, 'jobs');
    expect(sent[0].Message).toContain('recurring-billing');
  });

  it('says so when a watch cannot run', async () => {
    const { d, sent } = deps();
    d.cloudwatch = { send: jest.fn(async () => { throw new Error('denied'); }) } as any;
    await expect(runWatch(d, 'jobs')).rejects.toThrow('denied');
    expect(sent[0].Subject).toContain('could not run');
  });
});
