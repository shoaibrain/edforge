import { CloudWatchClient, GetMetricDataCommand, type MetricDataQuery } from '@aws-sdk/client-cloudwatch';
import { CognitoIdentityProviderClient, ListGroupsCommand } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetParametersByPathCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import type { Context } from 'aws-lambda';
import { countActiveStudents } from '../enrollment/active-students';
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
  /** #1785: tenants with their own user pool, which have no group in USER_POOL_ID. */
  tenantsWithOwnPool?: () => Promise<string[]>;
  now: () => Date;
  writeLine: (line: string) => void;
  /** Milliseconds left before the function times out. */
  remainingMs?: () => number;
  log?: (line: string) => void;
  /**
   * #1958 — present only when ACTIVE_STUDENT_COUNT_ENABLED=true (off by
   * default). Publishes one tenant's active-student count, with the date it was
   * counted, for the platform's usage meter. A failure is counted as a failed
   * tenant, so it folds into the existing nightly alarm.
   */
  emitActiveStudents?: (tenantId: string, activeStudents: number, asOf: string) => Promise<void>;
}

/** The event the platform's usage meter consumes (rule on source and detail-type; see lib/bootstrap-template/usage-meter.ts). */
export const ACTIVE_STUDENTS_EVENT_SOURCE = 'edforge.academics-reconcile';
export const ACTIVE_STUDENTS_DETAIL_TYPE = 'ActiveStudentsCounted';

export interface AcademicReconcileRun {
  tenants: number;
  /** Tenants that failed, or were not reached before the time reserve. */
  failedTenants: number;
  totals: ReconcileCounts;
  increased: ReconcileCheck[];
}

/** #1785: tenant ids published in the trusted-IdP registry with their own pool. No grant yet means none. */
export async function registeredTenantIds(ssm: Pick<SSMClient, 'send'>): Promise<string[]> {
  const ids: string[] = [];
  let token: string | undefined;
  try {
    do {
      const page = await ssm.send(new GetParametersByPathCommand({ Path: '/edforge/tenant-idp/', Recursive: false, NextToken: token }));
      for (const p of page.Parameters ?? []) {
        try {
          const v = JSON.parse(p.Value ?? '');
          if (typeof v.tenantId === 'string' && TENANT_ID.test(v.tenantId) && typeof v.userPoolId === 'string' && v.userPoolId) ids.push(v.tenantId);
        } catch {
          // not a tenant pool entry
        }
      }
      token = page.NextToken;
    } while (token);
  } catch (err) {
    if ((err as { name?: string })?.name === 'AccessDeniedException') return ids;
    throw err;
  }
  return ids;
}

async function tenantIds(deps: AcademicReconcileDeps): Promise<string[]> {
  const ids: string[] = deps.tenantsWithOwnPool ? await deps.tenantsWithOwnPool() : [];
  let token: string | undefined;
  do {
    const page = await deps.cognito.send(new ListGroupsCommand({ UserPoolId: deps.env.USER_POOL_ID, NextToken: token }));
    for (const g of page.Groups ?? []) if (g.GroupName && TENANT_ID.test(g.GroupName) && !ids.includes(g.GroupName)) ids.push(g.GroupName);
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
      const rows = await loadTenantRows(deps.doc, deps.env.TABLE_NAME, tenantId, undefined, today);
      const counts = reconcileTenant(rows, today);
      for (const code of RECONCILE_CHECKS) totals[code] += counts[code];
      if (deps.emitActiveStudents) {
        const testStudents = new Set(rows.students.filter((st) => st.isTestRecord).map((st) => st.studentId));
        await deps.emitActiveStudents(tenantId, countActiveStudents(rows.enrollments, testStudents), today);
      }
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

function activeStudentsEmitter(busName: string, region: string | undefined): NonNullable<AcademicReconcileDeps['emitActiveStudents']> {
  const events = new EventBridgeClient({ region });
  return async (tenantId, activeStudents, asOf) => {
    const out = await events.send(new PutEventsCommand({
      Entries: [{
        EventBusName: busName,
        Source: ACTIVE_STUDENTS_EVENT_SOURCE,
        DetailType: ACTIVE_STUDENTS_DETAIL_TYPE,
        Detail: JSON.stringify({ tenantId, activeStudents, asOf }),
      }],
    }));
    if (out.FailedEntryCount) throw new Error('active-student event was not accepted');
  };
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
    tenantsWithOwnPool: () => registeredTenantIds(new SSMClient({ region })),
    now: () => new Date(),
    writeLine: (line) => process.stdout.write(`${line}\n`),
    ...(context && { remainingMs: () => context.getRemainingTimeInMillis() }),
    ...(process.env.ACTIVE_STUDENT_COUNT_ENABLED === 'true' && process.env.EVENT_BUS_NAME && { emitActiveStudents: activeStudentsEmitter(process.env.EVENT_BUS_NAME, region) }),
    log: (line) => console.log(line),
  });
  console.log(JSON.stringify({ msg: 'academic reconcile done', tenants: run.tenants, failedTenants: run.failedTenants, increased: run.increased }));
  return run;
};
