/**
 * #2400 — the backend's limits and headroom, for sizing a soak or load test.
 *
 *   AWS_PROFILE=<read-only profile> AWS_REGION=<region> npx tsx scripts/ops/limits-report.ts [--days 7] [--out report.md]
 *
 * Read-only: it lists and describes, and reads CloudWatch metrics. It creates,
 * changes and deletes nothing. It prints counts and rates only: no account
 * ids, ARNs, tenant ids or hostnames, so the report can go in an issue.
 *
 * Covers what #2400 asks for: function concurrency (account limit, unreserved
 * room, reserved functions, the 7-day peak and throttles), the API stage
 * throttle against the real peak per second, each EdForge table's capacity
 * mode and 7-day throttling, and the applied Service Quotas for API Gateway,
 * Cognito sign-in and SES sending.
 *
 * Needs: lambda:GetAccountSettings, lambda:ListFunctions,
 * lambda:GetFunctionConcurrency, dynamodb:ListTables, dynamodb:DescribeTable,
 * cloudwatch:GetMetricData, cloudwatch:ListMetrics,
 * servicequotas:ListServiceQuotas.
 */
import { CloudWatchClient, GetMetricDataCommand, ListMetricsCommand, type MetricDataQuery } from '@aws-sdk/client-cloudwatch';
import { DescribeTableCommand, DynamoDBClient, ListTablesCommand } from '@aws-sdk/client-dynamodb';
import { GetAccountSettingsCommand, GetFunctionConcurrencyCommand, LambdaClient, ListFunctionsCommand } from '@aws-sdk/client-lambda';
import { ListServiceQuotasCommand, ServiceQuotasClient } from '@aws-sdk/client-service-quotas';
import { writeFileSync } from 'fs';
import { STAGE_DEFAULT_THROTTLE } from '../../server/lib/shared-infra/api-gateway-lambda';

export const EDFORGE_PREFIX = /^edforge-/;

/** The quotas the report shows, matched by name so no quota code is hard-coded. */
export const QUOTAS: Record<string, RegExp[]> = {
  apigateway: [/^Throttle rate$/i, /^Throttle burst rate$/i],
  'cognito-idp': [/UserAuthentication/i, /UserCreation/i, /AdminUserCreation/i, /UserAccountRecovery/i],
  ses: [/^Sending quota$/i, /^Maximum send rate$/i],
  lambda: [/^Concurrent executions$/i],
};

export interface Report {
  days: number;
  lambda: { accountLimit?: number; unreserved?: number; edforgeFunctions: number; reserved: { name: string; reserved: number }[]; peakConcurrent?: number; throttles: number };
  api: { stageRate: number; stageBurst: number; peakPerSecond?: number; busiestMinute?: string; throttled429?: number };
  tables: { name: string; mode: string; read?: number; write?: number; throttled: number }[];
  quotas: { service: string; name: string; value?: number; unit?: string }[];
}

export function headroom(limit: number | undefined, used: number | undefined): string {
  if (limit === undefined || used === undefined || limit <= 0) return 'unknown';
  return `${Math.max(0, Math.round((1 - used / limit) * 100))}% free`;
}

export function formatReport(r: Report, at: Date): string {
  const lines: string[] = [];
  lines.push(`# Backend limits and headroom (${at.toISOString().slice(0, 10)}, last ${r.days} days)`, '');
  lines.push('## Functions');
  lines.push(`- Account concurrency limit: ${r.lambda.accountLimit ?? 'unknown'}; unreserved: ${r.lambda.unreserved ?? 'unknown'}.`);
  lines.push(`- Peak concurrent executions: ${r.lambda.peakConcurrent ?? 'unknown'} (${headroom(r.lambda.accountLimit, r.lambda.peakConcurrent)}).`);
  lines.push(`- Throttled invocations: ${r.lambda.throttles}.`);
  lines.push(`- EdForge functions: ${r.lambda.edforgeFunctions}; with reserved concurrency: ${r.lambda.reserved.length ? r.lambda.reserved.map((f) => `${f.name} ${f.reserved}`).join(', ') : 'none'}.`, '');
  lines.push('## API');
  lines.push(`- Stage throttle (shared by every tenant): ${r.api.stageRate} requests a second, burst ${r.api.stageBurst}.`);
  lines.push(`- Peak: ${r.api.peakPerSecond === undefined ? 'unknown' : `${r.api.peakPerSecond.toFixed(2)} requests a second, averaged over the busiest minute${r.api.busiestMinute ? ` (${r.api.busiestMinute} UTC)` : ''}`} (${headroom(r.api.stageRate, r.api.peakPerSecond)}).`);
  lines.push(`- Requests answered 429: ${r.api.throttled429 ?? 'unknown'}.`, '');
  lines.push('## Tables');
  lines.push('| Table | Capacity | Provisioned read / write | Throttled requests |', '|---|---|---|---|');
  for (const t of r.tables) lines.push(`| ${t.name} | ${t.mode} | ${t.mode === 'on-demand' ? '-' : `${t.read ?? '?'} / ${t.write ?? '?'}`} | ${t.throttled} |`);
  lines.push('', '## Quotas (applied values)');
  for (const q of r.quotas) lines.push(`- ${q.service}: ${q.name}: ${q.value ?? 'unknown'}${q.unit && q.unit !== 'None' ? ` ${q.unit}` : ''}`);
  lines.push('');
  return lines.join('\n');
}

async function sumMetric(cw: CloudWatchClient, queries: MetricDataQuery[], start: Date, end: Date): Promise<Record<string, { values: number[]; timestamps: Date[] }>> {
  const out: Record<string, { values: number[]; timestamps: Date[] }> = {};
  for (let i = 0; i < queries.length; i += 400) {
    let token: string | undefined;
    do {
      const res = await cw.send(new GetMetricDataCommand({ MetricDataQueries: queries.slice(i, i + 400), StartTime: start, EndTime: end, NextToken: token }));
      for (const m of res.MetricDataResults ?? []) {
        const e = (out[m.Id!] ??= { values: [], timestamps: [] });
        e.values.push(...(m.Values ?? []));
        e.timestamps.push(...(m.Timestamps ?? []));
      }
      token = res.NextToken;
    } while (token);
  }
  return out;
}

export async function buildReport(days: number, clients = {
  lambda: new LambdaClient({}), ddb: new DynamoDBClient({}), cw: new CloudWatchClient({}), quotas: new ServiceQuotasClient({}),
}, now = new Date()): Promise<Report> {
  const start = new Date(now.getTime() - days * 86_400_000);
  const settings = await clients.lambda.send(new GetAccountSettingsCommand({}));

  const fnNames: string[] = [];
  let marker: string | undefined;
  do {
    const page = await clients.lambda.send(new ListFunctionsCommand({ Marker: marker }));
    fnNames.push(...(page.Functions ?? []).map((f) => f.FunctionName!).filter((n) => EDFORGE_PREFIX.test(n)));
    marker = page.NextMarker;
  } while (marker);
  const reserved: { name: string; reserved: number }[] = [];
  for (const name of fnNames) {
    const c = await clients.lambda.send(new GetFunctionConcurrencyCommand({ FunctionName: name }));
    if (c.ReservedConcurrentExecutions !== undefined) reserved.push({ name, reserved: c.ReservedConcurrentExecutions });
  }

  const tableNames: string[] = [];
  let last: string | undefined;
  do {
    const page = await clients.ddb.send(new ListTablesCommand({ ExclusiveStartTableName: last }));
    tableNames.push(...(page.TableNames ?? []).filter((n) => EDFORGE_PREFIX.test(n)));
    last = page.LastEvaluatedTableName;
  } while (last);
  const tables: Report['tables'] = [];
  for (const name of tableNames) {
    const t = (await clients.ddb.send(new DescribeTableCommand({ TableName: name }))).Table;
    const onDemand = t?.BillingModeSummary?.BillingMode === 'PAY_PER_REQUEST';
    tables.push({ name, mode: onDemand ? 'on-demand' : 'provisioned', read: t?.ProvisionedThroughput?.ReadCapacityUnits, write: t?.ProvisionedThroughput?.WriteCapacityUnits, throttled: 0 });
  }

  const apiNames = new Set<string>();
  let next: string | undefined;
  do {
    const page = await clients.cw.send(new ListMetricsCommand({ Namespace: 'AWS/ApiGateway', MetricName: 'Count', NextToken: next }));
    for (const m of page.Metrics ?? []) {
      const dims = m.Dimensions ?? [];
      const api = dims.find((d) => d.Name === 'ApiName')?.Value;
      if (api && dims.length === 1) apiNames.add(api);
    }
    next = page.NextToken;
  } while (next);

  const period = 60;
  const queries: MetricDataQuery[] = [
    { Id: 'conc', MetricStat: { Metric: { Namespace: 'AWS/Lambda', MetricName: 'ConcurrentExecutions' }, Period: 3600, Stat: 'Maximum' } },
    { Id: 'thr', MetricStat: { Metric: { Namespace: 'AWS/Lambda', MetricName: 'Throttles' }, Period: 86_400, Stat: 'Sum' } },
    ...[...apiNames].flatMap((api, i): MetricDataQuery[] => [
      { Id: `api${i}`, MetricStat: { Metric: { Namespace: 'AWS/ApiGateway', MetricName: 'Count', Dimensions: [{ Name: 'ApiName', Value: api }] }, Period: period, Stat: 'Sum' } },
    ]),
    ...tableNames.map((name, i): MetricDataQuery => ({ Id: `tbl${i}`, MetricStat: { Metric: { Namespace: 'AWS/DynamoDB', MetricName: 'ThrottledRequests', Dimensions: [{ Name: 'TableName', Value: name }] }, Period: 86_400, Stat: 'Sum' } })),
  ];
  const data = await sumMetric(clients.cw, queries, start, now);
  const sum = (v: number[] = []) => v.reduce((a, b) => a + b, 0);
  tables.forEach((t, i) => { t.throttled = sum(data[`tbl${i}`]?.values); });

  // Requests per minute across every API, added per timestamp, so the peak is the whole stage's.
  const perMinute = new Map<number, number>();
  [...apiNames].forEach((_a, i) => {
    const d = data[`api${i}`];
    d?.timestamps.forEach((ts, k) => perMinute.set(ts.getTime(), (perMinute.get(ts.getTime()) ?? 0) + (d.values[k] ?? 0)));
  });
  let busiest: [number, number] | undefined;
  for (const entry of perMinute) if (!busiest || entry[1] > busiest[1]) busiest = entry;

  const quotas: Report['quotas'] = [];
  for (const [service, patterns] of Object.entries(QUOTAS)) {
    let token: string | undefined;
    try {
      do {
        const page = await clients.quotas.send(new ListServiceQuotasCommand({ ServiceCode: service, NextToken: token }));
        for (const q of page.Quotas ?? []) if (patterns.some((p) => p.test(q.QuotaName ?? ''))) quotas.push({ service, name: q.QuotaName!, value: q.Value, unit: q.Unit });
        token = page.NextToken;
      } while (token);
    } catch (err) {
      quotas.push({ service, name: `not readable (${(err as Error).name})` });
    }
  }

  return {
    days,
    lambda: {
      accountLimit: settings.AccountLimit?.ConcurrentExecutions,
      unreserved: settings.AccountLimit?.UnreservedConcurrentExecutions,
      edforgeFunctions: fnNames.length,
      reserved,
      peakConcurrent: data.conc?.values.length ? Math.max(...data.conc.values) : undefined,
      throttles: sum(data.thr?.values),
    },
    api: {
      stageRate: STAGE_DEFAULT_THROTTLE.rateLimit,
      stageBurst: STAGE_DEFAULT_THROTTLE.burstLimit,
      peakPerSecond: busiest ? busiest[1] / period : undefined,
      busiestMinute: busiest ? new Date(busiest[0]).toISOString().slice(0, 16).replace('T', ' ') : undefined,
    },
    tables,
    quotas,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const arg = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const days = Number(arg('--days') ?? 7);
  if (!Number.isInteger(days) || days < 1 || days > 63) throw new Error('--days takes a whole number from 1 to 63 (one-minute metrics are kept 15 days; older minutes read as five-minute sums)');
  const report = formatReport(await buildReport(days), new Date());
  const out = arg('--out');
  if (out) writeFileSync(out, report);
  process.stdout.write(report);
}

if (require.main === module) {
  main().catch((err) => { process.stderr.write(`limits report failed: ${(err as Error).name}: ${(err as Error).message}\n`); process.exit(1); });
}
