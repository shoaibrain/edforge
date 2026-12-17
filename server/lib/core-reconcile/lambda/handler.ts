/**
 * CORE-10.B05 — nightly, read-only IAM reconciliation.
 *
 * Runs the R1–R12 checks of `scripts/operations/core-iam-reconcile.ts` for
 * every tenant and publishes the totals as EMF metrics in `EdForge/Core`:
 * `ReconcileFindings` per `Check`, and `ReconcileIncreasedChecks`, the number
 * of non-informational checks whose total rose since the previous run (read
 * back from CloudWatch). The Platform Core alarm (CORE-10.B04) watches the
 * latter. Nothing is written to any table and no identifier is logged.
 *
 * Tenants are the tenant groups of the BASIC pool (each named by its tenant
 * id, created by the provisioner) that have a tenant METADATA row.
 */
import { CloudWatchClient, GetMetricDataCommand, type MetricDataQuery } from '@aws-sdk/client-cloudwatch';
import { CognitoIdentityProviderClient, ListGroupsCommand } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetParametersByPathCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  FINDING_CODES,
  INFORMATIONAL,
  linkedUserIdsOutsideTenant,
  loadCognitoMembers,
  lookUpInPool,
  queryEntity,
  reconcile,
  type AssignmentRow,
  type FindingCode,
  type RoleRow,
  type StaffRow,
  type StudentRow,
  type UserRow,
} from '../../../../scripts/operations/core-iam-reconcile';

export const NAMESPACE = 'EdForge/Core';
export const FINDINGS_METRIC = 'ReconcileFindings';
export const INCREASED_METRIC = 'ReconcileIncreasedChecks';
const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ReconcileDeps {
  doc: Pick<DynamoDBDocumentClient, 'send'>;
  cognito: Pick<CognitoIdentityProviderClient, 'send'>;
  cloudwatch: Pick<CloudWatchClient, 'send'>;
  env: { IDENTITY_TABLE: string; ACADEMICS_TABLE: string; USER_POOL_ID: string };
  /** #1785: tenantId to its own user pool id; tenants without one live in USER_POOL_ID. */
  tenantPools?: () => Promise<Map<string, string>>;
  now: () => Date;
  writeLine: (line: string) => void;
}

export interface ReconcileRun {
  tenants: number;
  totals: Record<FindingCode, number>;
  increased: FindingCode[];
}

async function tenantIds(deps: ReconcileDeps, ownPools: Map<string, string>): Promise<string[]> {
  const ids: string[] = [...ownPools.keys()];
  let token: string | undefined;
  do {
    const page = await deps.cognito.send(new ListGroupsCommand({ UserPoolId: deps.env.USER_POOL_ID, NextToken: token }));
    for (const g of page.Groups ?? []) if (g.GroupName && TENANT_ID.test(g.GroupName) && !ownPools.has(g.GroupName)) ids.push(g.GroupName);
    token = page.NextToken;
  } while (token);
  const confirmed: string[] = [];
  for (const id of ids) {
    const meta = await deps.doc.send(new GetCommand({ TableName: deps.env.IDENTITY_TABLE, Key: { tenantId: id, entityKey: 'METADATA' }, ProjectionExpression: 'entityType' }));
    if (meta.Item?.entityType === 'TENANT') confirmed.push(id);
  }
  return confirmed;
}

/** The previous run's total per check: the latest datapoint in the last 36 hours, before this run. */
async function previousTotals(deps: ReconcileDeps): Promise<Partial<Record<FindingCode, number>>> {
  const now = deps.now();
  const queries: MetricDataQuery[] = FINDING_CODES.map((code, i) => ({
    Id: `c${i}`,
    MetricStat: { Metric: { Namespace: NAMESPACE, MetricName: FINDINGS_METRIC, Dimensions: [{ Name: 'Check', Value: code }] }, Period: 3600, Stat: 'Maximum' },
  }));
  const res = await deps.cloudwatch.send(new GetMetricDataCommand({
    MetricDataQueries: queries,
    StartTime: new Date(now.getTime() - 36 * 3600_000),
    EndTime: new Date(now.getTime() - 3600_000),
    ScanBy: 'TimestampDescending',
  }));
  const out: Partial<Record<FindingCode, number>> = {};
  for (const r of res.MetricDataResults ?? []) {
    const code = FINDING_CODES[Number(r.Id?.slice(1))];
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

/** #1785: tenants with their own user pool, from the trusted-IdP registry (tenantId to pool id). No grant yet means none. */
export async function registeredTenantPools(ssm: Pick<SSMClient, 'send'>): Promise<Map<string, string>> {
  const pools = new Map<string, string>();
  let token: string | undefined;
  try {
    do {
      const page = await ssm.send(new GetParametersByPathCommand({ Path: '/edforge/tenant-idp/', Recursive: false, NextToken: token }));
      for (const p of page.Parameters ?? []) {
        try {
          const v = JSON.parse(p.Value ?? '');
          if (typeof v.tenantId === 'string' && TENANT_ID.test(v.tenantId) && typeof v.userPoolId === 'string' && v.userPoolId) pools.set(v.tenantId, v.userPoolId);
        } catch {
          // not a tenant pool entry
        }
      }
      token = page.NextToken;
    } while (token);
  } catch (err) {
    if ((err as { name?: string })?.name === 'AccessDeniedException') return pools;
    throw err;
  }
  return pools;
}

export async function runReconcile(deps: ReconcileDeps): Promise<ReconcileRun> {
  const totals = Object.fromEntries(FINDING_CODES.map((c) => [c, 0])) as Record<FindingCode, number>;
  const { IDENTITY_TABLE, ACADEMICS_TABLE, USER_POOL_ID } = deps.env;
  const doc = deps.doc as DynamoDBDocumentClient;
  const cognito = deps.cognito as CognitoIdentityProviderClient;
  const ownPools = deps.tenantPools ? await deps.tenantPools() : new Map<string, string>();
  const tenants = await tenantIds(deps, ownPools);
  for (const tenantId of tenants) {
    const userPoolId = ownPools.get(tenantId) ?? USER_POOL_ID;
    const [users, roles, staff, students, assignments] = await Promise.all([
      queryEntity<UserRow>(doc, IDENTITY_TABLE, tenantId, 'USER'),
      queryEntity<RoleRow>(doc, IDENTITY_TABLE, tenantId, 'ROLE_ASSIGNMENT'),
      queryEntity<StaffRow>(doc, IDENTITY_TABLE, tenantId, 'STAFF'),
      queryEntity<StudentRow>(doc, ACADEMICS_TABLE, tenantId, 'STUDENT'),
      queryEntity<AssignmentRow>(doc, IDENTITY_TABLE, tenantId, 'STAFF_ASSIGNMENT'),
    ]);
    const cognitoMembers = await loadCognitoMembers(cognito, userPoolId, tenantId);
    const linkedUsersInPool = await lookUpInPool(cognito, userPoolId, linkedUserIdsOutsideTenant(students, users));
    const res = reconcile({ tenantId, users, roles, staff, students, assignments, cognitoMembers, linkedUsersInPool, now: deps.now() });
    for (const code of FINDING_CODES) totals[code] += res.counts[code] ?? 0;
  }

  const before = await previousTotals(deps);
  const increased = FINDING_CODES.filter((c) => !INFORMATIONAL.has(c) && before[c] !== undefined && totals[c] > before[c]!);
  const at = deps.now().getTime();
  for (const code of FINDING_CODES) deps.writeLine(emf(FINDINGS_METRIC, totals[code], { Check: code }, at));
  deps.writeLine(emf(INCREASED_METRIC, increased.length, {}, at));
  return { tenants: tenants.length, totals, increased };
}

export const handler = async (): Promise<ReconcileRun> => {
  const region = process.env.AWS_REGION;
  const run = await runReconcile({
    doc: DynamoDBDocumentClient.from(new DynamoDBClient({ region })),
    cognito: new CognitoIdentityProviderClient({ region, maxAttempts: 5 }),
    cloudwatch: new CloudWatchClient({ region }),
    env: {
      IDENTITY_TABLE: process.env.IDENTITY_TABLE ?? '',
      ACADEMICS_TABLE: process.env.ACADEMICS_TABLE ?? '',
      USER_POOL_ID: process.env.USER_POOL_ID ?? '',
    },
    tenantPools: () => registeredTenantPools(new SSMClient({ region })),
    now: () => new Date(),
    writeLine: (line) => process.stdout.write(`${line}\n`),
  });
  console.log(JSON.stringify({ msg: 'core reconcile done', tenants: run.tenants, increased: run.increased }));
  return run;
};
