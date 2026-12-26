/**
 * What no alarm covers, emailed to the operator topic from code (the alarm
 * budget is full): the web app not answering, a job that caught its own
 * failure, and once a day whether every nightly job ran. The daily email is
 * sent even when all is well, so a missing one means this watch is down.
 */
import { CloudWatchClient, GetMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';

export const FINANCE_JOBS = ['recurring-billing', 'overdue-detection', 'unbilled-accounts-check', 'payment-sweep'] as const;

export interface WatchDeps {
  cloudwatch: Pick<CloudWatchClient, 'send'>;
  sns: Pick<SNSClient, 'send'>;
  fetch: typeof fetch;
  wait: (ms: number) => Promise<unknown>;
  now: () => Date;
  env: Record<string, string | undefined>;
  /** Sites already reported as down. */
  reported: Set<string>;
}

/** The finance jobs that run at least daily; the payment sweep can be switched off. */
export const FINANCE_JOBS_DAILY = ['recurring-billing', 'overdue-detection', 'unbilled-accounts-check'] as const;

const list = (csv: string | undefined) => (csv ?? '').split(',').map((v) => v.trim()).filter(Boolean);
const HOUR_MS = 60 * 60 * 1000;
const RETRY_AFTER_MS = 30_000;

/** Why a URL counts as down, or undefined. Any answer below 500 means something is serving. */
async function downReason(deps: WatchDeps, url: string): Promise<string | undefined> {
  try {
    const res = await deps.fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    return res.status >= 500 ? `answered ${res.status}` : undefined;
  } catch (err) {
    return `did not answer (${err instanceof Error ? err.name : 'unknown error'})`;
  }
}

/** Sites that newly went down. A warm function remembers what it already reported; a cold start may repeat it once. */
export async function siteProblems(deps: WatchDeps): Promise<string[]> {
  const problems: string[] = [];
  for (const url of list(deps.env.UPTIME_URLS)) {
    let reason = await downReason(deps, url);
    if (reason) {
      await deps.wait(RETRY_AFTER_MS);
      reason = await downReason(deps, url);
    }
    if (!reason) deps.reported.delete(url);
    else if (!deps.reported.has(url)) problems.push(`${new URL(url).host} ${reason}, twice 30 seconds apart`);
  }
  return problems;
}

interface Reading {
  readonly label: string;
  readonly namespace: string;
  readonly metric: string;
  readonly dimensions: Record<string, string>;
  readonly stat: 'Sum' | 'Maximum' | 'Minimum';
}

type Points = { at: number; value: number }[];

async function read(deps: WatchDeps, start: Date, end: Date, period: number, readings: Reading[]): Promise<Points[]> {
  const out = await deps.cloudwatch.send(new GetMetricDataCommand({
    StartTime: start,
    EndTime: end,
    MetricDataQueries: readings.map((r, i) => ({
      Id: `m${i}`,
      MetricStat: {
        Metric: { Namespace: r.namespace, MetricName: r.metric, Dimensions: Object.entries(r.dimensions).map(([Name, Value]) => ({ Name, Value })) },
        Period: period,
        Stat: r.stat,
      },
    })),
  }));
  return readings.map((_, i) => {
    const result = out.MetricDataResults?.find((x) => x.Id === `m${i}`);
    return (result?.Values ?? []).map((value, j) => ({ at: result!.Timestamps![j]!.getTime(), value }));
  });
}

/** Failures a job reports in a metric instead of a function error. */
export function faultSignals(): (Reading & { above: number })[] {
  const core = (label: string, metric: string, stat: 'Sum' | 'Maximum', above: number, dimensions: Record<string, string> = {}) =>
    ({ label, namespace: 'EdForge/Core', metric, stat, above, dimensions });
  return [
    ...FINANCE_JOBS.map((job) => ({ label: `the ${job} job failed`, namespace: 'EdForge/Finance', metric: 'FinanceScheduledJobNotRun', stat: 'Sum' as const, above: 0, dimensions: { Job: job, Reason: 'failed' } })),
    ...['identity', 'academics'].flatMap((service) => [
      core(`${service}: an access or background-item failure was recorded`, 'IamFailure', 'Sum', 0, { Service: service }),
      core(`${service}: queued events are more than 15 minutes overdue`, 'OutboxOverdueSeconds', 'Maximum', 900, { Service: service }),
    ]),
    core('a removal skipped a user belonging to another workspace', 'LifecycleForeignUserSkipped', 'Sum', 0),
    core('the nightly access check found more differences than before', 'ReconcileIncreasedChecks', 'Sum', 0),
    { label: 'the nightly academic check found more differences than before', namespace: 'EdForge/Academics', metric: 'AcademicReconcileIncreasedChecks', stat: 'Sum' as const, above: 0, dimensions: {} },
  ];
}

const hours = (n: number) => n * HOUR_MS;

/** Faults that started in the last full clock hour: one that was already there an hour before is not sent again. */
export async function jobProblems(deps: WatchDeps): Promise<string[]> {
  const end = new Date(Math.floor(deps.now().getTime() / HOUR_MS) * HOUR_MS);
  const signals = faultSignals();
  const points = await read(deps, new Date(end.getTime() - hours(2)), end, HOUR_MS / 1000, signals);
  const lastHour = end.getTime() - HOUR_MS;
  return signals
    .filter((s, i) => {
      const bad = points[i]!.filter((p) => p.value > s.above);
      return bad.some((p) => p.at >= lastHour) && !bad.some((p) => p.at < lastHour);
    })
    .map((s) => `${s.label}, in the hour to ${end.toISOString()}; see that service's logs`);
}

/** Everything that should have happened in the last 24 hours, and what is still waiting. */
export async function dailyProblems(deps: WatchDeps): Promise<string[]> {
  const end = deps.now();
  const nightly = list(deps.env.NIGHTLY_FUNCTIONS);
  const lambda = (name: string, metric: string): Reading => ({ label: name, namespace: 'AWS/Lambda', metric, stat: 'Sum', dimensions: { FunctionName: name } });
  const finance = (job: string): Reading => ({ label: job, namespace: 'EdForge/Finance', metric: 'FinanceScheduledJobNotRun', stat: 'Minimum', dimensions: { Job: job } });
  const signals = faultSignals();
  const readings: Reading[] = [
    ...nightly.map((n) => lambda(n, 'Invocations')),
    ...nightly.map((n) => lambda(n, 'Errors')),
    ...FINANCE_JOBS_DAILY.map(finance),
    { label: 'academic check', namespace: 'EdForge/Academics', metric: 'AcademicReconcileFailedTenants', stat: 'Sum', dimensions: {} },
    { label: 'watch', ...lambda(deps.env.AWS_LAMBDA_FUNCTION_NAME ?? '', 'Errors') },
    { label: 'parked events', namespace: 'AWS/SQS', metric: 'ApproximateNumberOfMessagesVisible', stat: 'Maximum', dimensions: { QueueName: deps.env.FINAL_DLQ_NAME ?? '' } },
    ...signals,
  ];
  const points = await read(deps, new Date(end.getTime() - hours(24)), end, 24 * HOUR_MS / 1000, readings);
  let next = 0;
  const take = (n: number) => points.slice(next, (next += n));
  const total = (p: Points) => p.reduce((sum, x) => sum + x.value, 0);
  const invocations = take(nightly.length).map(total);
  const errors = take(nightly.length).map(total);
  const problems = nightly.flatMap((name, i) => {
    if (invocations[i] === 0) return [`${name} did not run`];
    return invocations[i]! <= errors[i]! ? [`${name} ran and failed every time`] : [];
  });
  take(FINANCE_JOBS_DAILY.length).forEach((p, i) => {
    if (!p.some((x) => x.value === 0)) problems.push(`the ${FINANCE_JOBS_DAILY[i]} job did not complete once`);
  });
  const [academic, watch, parked] = take(3);
  if (total(academic!) > 0) problems.push('the nightly academic check could not check every workspace');
  if (total(watch!) > 0) problems.push('a run of this watch failed');
  const waiting = Math.max(0, ...parked!.map((x) => x.value));
  if (waiting > 0) problems.push(`${waiting} event(s) parked in ${deps.env.FINAL_DLQ_NAME}`);
  take(signals.length).forEach((p, i) => {
    if (p.some((x) => x.value > signals[i]!.above)) problems.push(signals[i]!.label);
  });
  return problems;
}

export async function runWatch(deps: WatchDeps, check: string | undefined): Promise<{ problems: string[] }> {
  const publish = (subject: string, message: string) => deps.sns.send(new PublishCommand({
    TopicArn: deps.env.OPERATOR_TOPIC_ARN,
    Subject: `EdForge ${deps.env.ENVIRONMENT_LABEL ?? ''}: ${subject}`,
    Message: message,
  }));
  try {
    if (check === 'daily') {
      const problems = await dailyProblems(deps);
      if (problems.length === 0) await publish('all nightly jobs ran', 'Every nightly job ran in the last 24 hours and nothing is waiting. If this email stops arriving, the watch is down.');
      else await publish(`daily check, ${problems.length} problem(s)`, problems.join('\n'));
      return { problems };
    }
    const problems = check === 'jobs' ? await jobProblems(deps) : await siteProblems(deps);
    if (problems.length > 0) await publish(check === 'jobs' ? 'a background job failed' : 'the site is not answering', problems.join('\n'));
    if (check !== 'jobs') list(deps.env.UPTIME_URLS).filter((u) => problems.some((p) => p.startsWith(`${new URL(u).host} `))).forEach((u) => deps.reported.add(u));
    return { problems };
  } catch (err) {
    await publish('a watch could not run', `The ${check ?? 'site'} watch stopped with ${err instanceof Error ? err.name : 'an unknown error'}.`);
    throw err;
  }
}

const reportedDown = new Set<string>();

export async function handler(event: { check?: string }): Promise<{ problems: string[] }> {
  return runWatch({
    cloudwatch: new CloudWatchClient({}),
    sns: new SNSClient({}),
    fetch,
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => new Date(),
    env: process.env,
    reported: reportedDown,
  }, event?.check);
}
