import { runWatch, faultSignals, FINANCE_JOBS_DAILY, type WatchDeps } from './watch';
import { nightlyFunctions, FINAL_DLQ_NAME } from '../operator-watch';
import { CORE_NAMESPACE, IAM_FAILURE_ROLLUP_METRIC, OUTBOX_OVERDUE_METRIC, OUTBOX_OVERDUE_ALARM_SECONDS, FOREIGN_USER_SKIPPED_METRIC, RECONCILE_INCREASE_METRIC } from '../../tenant-template/core-iam-alarm';
import { ACADEMICS_NAMESPACE, ACADEMIC_RECONCILE_FAILED_TENANTS_METRIC, ACADEMIC_RECONCILE_INCREASE_METRIC } from '../../tenant-template/academic-reconcile';

const NOW = new Date('2026-01-10T23:00:00Z');
const NIGHTLY = nightlyFunctions('basic');

/** A healthy day: every function ran once, every finance job completed, nothing waiting. */
function healthy(key: string): number[] {
  if (key.startsWith('AWS/Lambda Invocations')) return [1];
  if (key.includes('FinanceScheduledJobNotRun') && !key.includes('failed')) return [0];
  return [];
}

function deps(over: { status?: number | 'throw'; metric?: (key: string) => Array<number | [number, number]> | undefined } = {}) {
  const sent: Array<Record<string, any>> = [];
  const queries: Array<Record<string, any>> = [];
  const state = { status: over.status ?? 200 };
  const d: WatchDeps = {
    sns: { send: jest.fn(async (c: any) => { sent.push(c.input); return {}; }) } as any,
    cloudwatch: { send: jest.fn(async (c: any) => {
      queries.push(c.input);
      return { MetricDataResults: c.input.MetricDataQueries.map((q: any) => {
        const m = q.MetricStat.Metric;
        const key = `${m.Namespace} ${m.MetricName} ${m.Dimensions.map((x: any) => x.Value).join(' ')}`;
        // A number is a point half an hour ago; a pair is [hours ago, value].
        const points = (over.metric?.(key) ?? healthy(key)).map((v) => (Array.isArray(v) ? v : [0.5, v]) as [number, number]);
        return { Id: q.Id, Values: points.map((p) => p[1]), Timestamps: points.map((p) => new Date(NOW.getTime() - p[0] * 3_600_000)) };
      }) };
    }) } as any,
    fetch: jest.fn(async () => {
      if (state.status === 'throw') throw new TypeError('unreachable');
      return { status: state.status } as Response;
    }) as unknown as typeof fetch,
    wait: jest.fn(async () => undefined),
    now: () => NOW,
    env: { UPTIME_URLS: 'https://app.example.test', OPERATOR_TOPIC_ARN: 'arn:topic', ENVIRONMENT_LABEL: 'basic', NIGHTLY_FUNCTIONS: NIGHTLY.join(','), FINAL_DLQ_NAME, AWS_LAMBDA_FUNCTION_NAME: 'edforge-operator-watch-basic' },
    reported: new Set(),
  };
  return { d, sent, queries, state };
}

describe('daily job check', () => {
  const run = async (metric?: (key: string) => Array<number | [number, number]> | undefined) => {
    const { d, sent } = deps({ metric });
    await runWatch(d, 'daily');
    expect(sent).toHaveLength(1);
    return sent[0]!;
  };

  it('sends the all-clear on a healthy day, so silence means trouble', async () => {
    expect((await run()).Subject).toContain('all nightly jobs ran');
  });

  it.each(NIGHTLY)('%s killed: not run, or failing every attempt', async (name) => {
    const gone = await run((k) => (k === `AWS/Lambda Invocations ${name}` ? [] : undefined));
    expect(gone.Message).toBe(`${name} did not run`);
    const failing = await run((k) => (k === `AWS/Lambda Invocations ${name}` || k === `AWS/Lambda Errors ${name}` ? [3] : undefined));
    expect(failing.Message).toBe(`${name} ran and failed every time`);
  });

  it.each(FINANCE_JOBS_DAILY)('%s killed: no completed run', async (job) => {
    for (const values of [[], [1]]) {
      const mail = await run((k) => (k === `EdForge/Finance FinanceScheduledJobNotRun ${job}` ? values : undefined));
      expect(mail.Message).toBe(`the ${job} job did not complete once`);
    }
  });

  it.each(faultSignals().map((s) => [s.label, s] as const))('%s', async (label, signal) => {
    const key = `${signal.namespace} ${signal.metric} ${Object.values(signal.dimensions).join(' ')}`;
    expect((await run((k) => (k === key ? [signal.above + 1] : undefined))).Message).toBe(label);
  });

  it('reports a partial academic check, parked events and a failed watch run', async () => {
    const mail = await run((k) => {
      if (k.startsWith(`${ACADEMICS_NAMESPACE} ${ACADEMIC_RECONCILE_FAILED_TENANTS_METRIC}`)) return [1];
      if (k.includes(FINAL_DLQ_NAME)) return [2];
      if (k === 'AWS/Lambda Errors edforge-operator-watch-basic') return [1];
      return undefined;
    });
    expect(mail.Subject).toContain('3 problem(s)');
    expect(mail.Message).toContain('2 event(s) parked');
  });

  it('asks for the queue, the functions and the statistics by their real names', async () => {
    const { d, queries } = deps();
    await runWatch(d, 'daily');
    const asked = queries[0]!.MetricDataQueries.map((q: any) => q.MetricStat);
    const functions = asked.filter((q: any) => q.Metric.MetricName === 'Invocations').map((q: any) => q.Metric.Dimensions[0].Value);
    expect(functions).toEqual([
      'edforge-core-reconcile-basic', 'edforge-academics-basic-reconcile', 'edforge-platform-health-basic',
      'edforge-plan-clock', 'edforge-analytics-rollup', 'edforge-reporting-scheduler', 'edforge-documents-retention',
    ]);
    expect(asked.find((q: any) => q.Metric.Namespace === 'AWS/SQS')).toMatchObject({
      Stat: 'Maximum',
      Metric: { MetricName: 'ApproximateNumberOfMessagesVisible', Dimensions: [{ Name: 'QueueName', Value: 'edforge-event-final-dlq-prod' }] },
    });
    const completed = asked.filter((q: any) => q.Metric.MetricName === 'FinanceScheduledJobNotRun' && q.Metric.Dimensions.length === 1);
    expect(completed.map((q: any) => q.Stat)).toEqual(['Minimum', 'Minimum', 'Minimum']);
  });

  it('reads the metric names the services publish', () => {
    expect(faultSignals().map((s) => `${s.namespace} ${s.metric}`)).toContain(`${ACADEMICS_NAMESPACE} ${ACADEMIC_RECONCILE_INCREASE_METRIC}`);
    const names = faultSignals().filter((s) => s.namespace === CORE_NAMESPACE).map((s) => s.metric);
    expect(new Set(names)).toEqual(new Set([IAM_FAILURE_ROLLUP_METRIC, OUTBOX_OVERDUE_METRIC, FOREIGN_USER_SKIPPED_METRIC, RECONCILE_INCREASE_METRIC]));
    expect(faultSignals().find((s) => s.metric === OUTBOX_OVERDUE_METRIC)!.above).toBe(OUTBOX_OVERDUE_ALARM_SECONDS);
  });
});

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

  it('emails one outage once, and again only after it recovered', async () => {
    const { d, sent, state } = deps({ status: 503 });
    await runWatch(d, 'site');
    await runWatch(d, 'site');
    expect(sent).toHaveLength(1);
    state.status = 200;
    await runWatch(d, 'site');
    state.status = 503;
    await runWatch(d, 'site');
    expect(sent).toHaveLength(2);
  });

  it('emails a job that started failing, and not again the next hour', async () => {
    const failing = (points: Array<[number, number]>) => (k: string) => (k === 'EdForge/Finance FinanceScheduledJobNotRun overdue-detection failed' ? points : undefined);
    const first = deps({ metric: failing([[0.5, 1]]) });
    await runWatch(first.d, 'jobs');
    expect(first.queries[0]!.StartTime).toEqual(new Date('2026-01-10T21:00:00Z'));
    expect(first.sent[0]!.Message).toContain('overdue-detection');
    const still = deps({ metric: failing([[0.5, 1], [1.5, 1]]) });
    await runWatch(still.d, 'jobs');
    expect(still.sent).toHaveLength(0);
  });

  it('says so when a watch cannot run', async () => {
    const { d, sent } = deps();
    d.cloudwatch = { send: jest.fn(async () => { throw new Error('denied'); }) } as any;
    await expect(runWatch(d, 'jobs')).rejects.toThrow('denied');
    expect(sent[0].Subject).toContain('could not run');
  });
});
