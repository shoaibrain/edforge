import { CloudWatchClient, GetMetricDataCommand, type MetricDataQuery } from '@aws-sdk/client-cloudwatch';
import { CognitoIdentityProviderClient, ListGroupsCommand } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import type { Context } from 'aws-lambda';
import { loadTenantRows, RECONCILE_CHECKS, reconcileTenant, type ReconcileCheck, type ReconcileCounts } from './academic-reconcile';

/**
 * ACAD-10.B02 (#1267) — the nightly entry (`index.reconcileHandler`), on its
 * own read-only role: query on the academics table, get on the
 * identity table's tenant METADATA rows, list the tenant pool's groups, read
 * metrics. It runs `reconcileTenant` for every tenant and publishes the
 * totals as EMF metrics in `EdForge/Academics`: `AcademicReconcileFindings`
 * per `Check`, and `AcademicReconcileIncreasedChecks`, the number of checks
 * whose total rose since the previous run (read back from CloudWatch), which
 * the opt-in alarm watches, with `AcademicReconcileFailedTenants` and the
 * function's Errors. Nothing is written and no identifier is logged.
 *
 * One tenant's failure (a throttle, more rows than TENANT_ROW_CAP) is counted
 * and the run goes on; when the time left falls under TIME_RESERVE_MS the
 * remaining tenants are counted as failed and the run stops. The running
 * totals are published after every tenant, so a run that dies midway still
 * leaves what it counted (the alarm reads the Maximum).
 *
 * Tenants are the tenant groups of the BASIC pool (each named by its tenant
 * id, created by the provisioner) that have a tenant METADATA row, as the
 * Platform Core reconciliation (CORE-10.B05) finds them.
 */
export const NAMESPACE = 'EdForge/Academics';
export const FINDINGS_METRIC = 'AcademicReconcileFindings';
export const INCREASED_METRIC = 'AcademicReconcileIncreasedChecks';
export const FAILED_TENANTS_METRIC = 'AcademicReconcileFailedTenants';
/** Time kept back from the function timeout for the previous-night read and the last metrics. */
export const TIME_RESERVE_MS = 60_000;
const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AcademicReconcileDeps {
  doc: Pick<DynamoDBDocumentClient, 'send'>;
  cognito: Pick<CognitoIdentityProviderClient, 'send'>;
  cloudwatch: Pick<CloudWatchClient, 'send'>;
  env: { TABLE_NAME: string; IDENTITY_TABLE_NAME: string; USER_POOL_ID: string };
  now: () => Date;
  writeLine: (line: string) => void;
  /** Milliseconds left before the function times out. */
  remainingMs?: () => number;
  log?: (line: string) => void;
}

export interface AcademicReconcileRun {
  tenants: number;
  /** Tenants that failed, or were not reached before the time reserve. */
  failedTenants: number;
  totals: ReconcileCounts;
  increased: ReconcileCheck[];
}

async function tenantIds(deps: AcademicReconcileDeps): Promise<string[]> {
  const ids: string[] = [];
  let token: string | undefined;
  do {
    const page = await deps.cognito.send(new ListGroupsCommand({ UserPoolId: deps.env.USER_POOL_ID, NextToken: token }));
    for (const g of page.Groups ?? []) if (g.GroupName && TENANT_ID.test(g.GroupName)) ids.push(g.GroupName);
    token = page.NextToken;
  } while (token);
  const confirmed: string[] = [];
  for (const id of ids) {
    const meta = await deps.doc.send(new GetCommand({ TableName: deps.env.IDENTITY_TABLE_NAME, Key: { tenantId: id, entityKey: 'METADATA' }, ProjectionExpression: 'entityType' }));
    if (meta.Item?.entityType === 'TENANT') confirmed.push(id);
  }
  return confirmed;
}

/** The previous run's total per check: the latest datapoint in the last 36 hours, before this run. */
async function previousTotals(deps: AcademicReconcileDeps): Promise<Partial<ReconcileCounts>> {
  const now = deps.now();
  const queries: MetricDataQuery[] = RECONCILE_CHECKS.map((code, i) => ({
    Id: `c${i}`,
    MetricStat: { Metric: { Namespace: NAMESPACE, MetricName: FINDINGS_METRIC, Dimensions: [{ Name: 'Check', Value: code }] }, Period: 3600, Stat: 'Maximum' },
  }));
  const res = await deps.cloudwatch.send(new GetMetricDataCommand({
    MetricDataQueries: queries,
    StartTime: new Date(now.getTime() - 36 * 3600_000),
    EndTime: new Date(now.getTime() - 3600_000),
    ScanBy: 'TimestampDescending',
  }));
  const out: Partial<ReconcileCounts> = {};
  for (const r of res.MetricDataResults ?? []) {
    const code = RECONCILE_CHECKS[Number(r.Id?.slice(1))];
    if (code && r.Values && r.Values.length > 0) out[code] = r.Values[0];
  }
  return out;
}

function emf(metric: string, value: number, dims: Record<string, string>, at: number): string {
  return JSON.stringify({
    _aws: { Timestamp: at, CloudWatchMetrics: [{ Namespace: NAMESPACE, Dimensions: [Object.keys(dims)], Metrics: [{ Name: metric, Unit: 'Count' }] }] },
    ...dims,
    [metric]: value,
  });
}

export async function runAcademicReconcile(deps: AcademicReconcileDeps): Promise<AcademicReconcileRun> {
  const log = deps.log ?? (() => undefined);
  const totals = Object.fromEntries(RECONCILE_CHECKS.map((c) => [c, 0])) as ReconcileCounts;
  const today = deps.now().toISOString().slice(0, 10);
  const tenants = await tenantIds(deps);
  let failedTenants = 0;
  const publish = () => {
    const at = deps.now().getTime();
    for (const code of RECONCILE_CHECKS) deps.writeLine(emf(FINDINGS_METRIC, totals[code], { Check: code }, at));
    deps.writeLine(emf(FAILED_TENANTS_METRIC, failedTenants, {}, at));
  };
  for (const [i, tenantId] of tenants.entries()) {
    if (deps.remainingMs && deps.remainingMs() < TIME_RESERVE_MS) {
      failedTenants += tenants.length - i;
      log(JSON.stringify({ msg: 'academic reconcile out of time', notReached: tenants.length - i }));
      break;
    }
    try {
      const counts = reconcileTenant(await loadTenantRows(deps.doc, deps.env.TABLE_NAME, tenantId, undefined, today), today);
      for (const code of RECONCILE_CHECKS) totals[code] += counts[code];
    } catch (err) {
      failedTenants++;
      log(JSON.stringify({ msg: 'academic reconcile tenant failed', error: (err as { name?: string })?.name ?? 'Error' }));
    }
    publish();
  }
  if (tenants.length === 0) publish();
  const before = await previousTotals(deps);
  const increased = RECONCILE_CHECKS.filter((c) => before[c] !== undefined && totals[c] > before[c]!);
  deps.writeLine(emf(INCREASED_METRIC, increased.length, {}, deps.now().getTime()));
  return { tenants: tenants.length, failedTenants, totals, increased };
}

export const reconcileHandler = async (_event?: unknown, context?: Pick<Context, 'getRemainingTimeInMillis'>): Promise<AcademicReconcileRun> => {
  const region = process.env.AWS_REGION;
  const run = await runAcademicReconcile({
    doc: DynamoDBDocumentClient.from(new DynamoDBClient({ region })),
    cognito: new CognitoIdentityProviderClient({ region, maxAttempts: 5 }),
    cloudwatch: new CloudWatchClient({ region }),
    env: {
      TABLE_NAME: process.env.TABLE_NAME ?? '',
      IDENTITY_TABLE_NAME: process.env.IDENTITY_TABLE_NAME ?? '',
      USER_POOL_ID: process.env.USER_POOL_ID ?? '',
    },
    now: () => new Date(),
    writeLine: (line) => process.stdout.write(`${line}\n`),
    ...(context && { remainingMs: () => context.getRemainingTimeInMillis() }),
    log: (line) => console.log(line),
  });
  console.log(JSON.stringify({ msg: 'academic reconcile done', tenants: run.tenants, failedTenants: run.failedTenants, increased: run.increased }));
  return run;
};
