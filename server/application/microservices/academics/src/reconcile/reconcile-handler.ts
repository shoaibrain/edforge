import { CloudWatchClient, GetMetricDataCommand, type MetricDataQuery } from '@aws-sdk/client-cloudwatch';
import { CognitoIdentityProviderClient, ListGroupsCommand } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { loadTenantRows, RECONCILE_CHECKS, reconcileTenant, type ReconcileCheck, type ReconcileCounts } from './academic-reconcile';

/**
 * ACAD-10.B02 (#1267) — the nightly entry (`index.reconcileHandler`), on its
 * own read-only role: query and get on the academics table, get on the
 * identity table's tenant METADATA rows, list the tenant pool's groups, read
 * metrics. It runs `reconcileTenant` for every tenant and publishes the
 * totals as EMF metrics in `EdForge/Academics`: `AcademicReconcileFindings`
 * per `Check`, and `AcademicReconcileIncreasedChecks`, the number of checks
 * whose total rose since the previous run (read back from CloudWatch), which
 * the opt-in alarm watches. Nothing is written and no identifier is logged.
 *
 * Tenants are the tenant groups of the BASIC pool (each named by its tenant
 * id, created by the provisioner) that have a tenant METADATA row, as the
 * Platform Core reconciliation (CORE-10.B05) finds them.
 */
export const NAMESPACE = 'EdForge/Academics';
export const FINDINGS_METRIC = 'AcademicReconcileFindings';
export const INCREASED_METRIC = 'AcademicReconcileIncreasedChecks';
const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AcademicReconcileDeps {
  doc: Pick<DynamoDBDocumentClient, 'send'>;
  cognito: Pick<CognitoIdentityProviderClient, 'send'>;
  cloudwatch: Pick<CloudWatchClient, 'send'>;
  env: { TABLE_NAME: string; IDENTITY_TABLE_NAME: string; USER_POOL_ID: string };
  now: () => Date;
  writeLine: (line: string) => void;
}

export interface AcademicReconcileRun {
  tenants: number;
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
  const totals = Object.fromEntries(RECONCILE_CHECKS.map((c) => [c, 0])) as ReconcileCounts;
  const today = deps.now().toISOString().slice(0, 10);
  const tenants = await tenantIds(deps);
  for (const tenantId of tenants) {
    const counts = reconcileTenant(await loadTenantRows(deps.doc, deps.env.TABLE_NAME, tenantId), today);
    for (const code of RECONCILE_CHECKS) totals[code] += counts[code];
  }
  const before = await previousTotals(deps);
  const increased = RECONCILE_CHECKS.filter((c) => before[c] !== undefined && totals[c] > before[c]!);
  const at = deps.now().getTime();
  for (const code of RECONCILE_CHECKS) deps.writeLine(emf(FINDINGS_METRIC, totals[code], { Check: code }, at));
  deps.writeLine(emf(INCREASED_METRIC, increased.length, {}, at));
  return { tenants: tenants.length, totals, increased };
}

export const reconcileHandler = async (): Promise<AcademicReconcileRun> => {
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
  });
  console.log(JSON.stringify({ msg: 'academic reconcile done', tenants: run.tenants, increased: run.increased }));
  return run;
};
