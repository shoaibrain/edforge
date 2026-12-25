/**
 * Two things no alarm covers, emailed to the operator topic from code (the
 * alarm budget is full): the web app not answering, and a finance timer that
 * caught its own failure, which raises no function error.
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
}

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

export async function siteProblems(deps: WatchDeps): Promise<string[]> {
  const urls = (deps.env.UPTIME_URLS ?? '').split(',').map((u) => u.trim()).filter(Boolean);
  const problems: string[] = [];
  for (const url of urls) {
    if (!(await downReason(deps, url))) continue;
    await deps.wait(RETRY_AFTER_MS);
    const again = await downReason(deps, url);
    if (again) problems.push(`${new URL(url).host} ${again}, twice 30 seconds apart`);
  }
  return problems;
}

/** Failed finance windows in the last full clock hour, so each is reported by exactly one hourly run. */
export async function jobProblems(deps: WatchDeps): Promise<string[]> {
  const end = new Date(Math.floor(deps.now().getTime() / HOUR_MS) * HOUR_MS);
  const out = await deps.cloudwatch.send(new GetMetricDataCommand({
    StartTime: new Date(end.getTime() - HOUR_MS),
    EndTime: end,
    MetricDataQueries: FINANCE_JOBS.map((job, i) => ({
      Id: `j${i}`,
      Label: job,
      MetricStat: {
        Metric: {
          Namespace: 'EdForge/Finance',
          MetricName: 'FinanceScheduledJobNotRun',
          Dimensions: [{ Name: 'Job', Value: job }, { Name: 'Reason', Value: 'failed' }],
        },
        Period: HOUR_MS / 1000,
        Stat: 'Sum',
      },
    })),
  }));
  return (out.MetricDataResults ?? [])
    .filter((r) => (r.Values ?? []).some((v) => v > 0))
    .map((r) => `the ${r.Label} job failed in the hour to ${end.toISOString()}; see the finance scheduled function's log`);
}

export async function runWatch(deps: WatchDeps, check: string | undefined): Promise<{ problems: string[] }> {
  const publish = (subject: string, message: string) => deps.sns.send(new PublishCommand({
    TopicArn: deps.env.OPERATOR_TOPIC_ARN,
    Subject: `EdForge ${deps.env.ENVIRONMENT_LABEL ?? ''}: ${subject}`,
    Message: message,
  }));
  try {
    const problems = check === 'jobs' ? await jobProblems(deps) : await siteProblems(deps);
    if (problems.length > 0) await publish(check === 'jobs' ? 'a finance job failed' : 'the site is not answering', problems.join('\n'));
    return { problems };
  } catch (err) {
    await publish('a watch could not run', `The ${check ?? 'site'} watch stopped with ${err instanceof Error ? err.name : 'an unknown error'}.`);
    throw err;
  }
}

export async function handler(event: { check?: string }): Promise<{ problems: string[] }> {
  return runWatch({
    cloudwatch: new CloudWatchClient({}),
    sns: new SNSClient({}),
    fetch,
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => new Date(),
    env: process.env,
  }, event?.check);
}
