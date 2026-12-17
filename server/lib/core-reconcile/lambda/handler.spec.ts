/**
 * CORE-10.B05 — the nightly reconciliation: every tenant group with a tenant
 * METADATA row is checked, the per-check totals are published, and the checks
 * whose totals rose since the previous run are counted. Nothing is written
 * and no identifier reaches the output.
 */
import { registeredTenantPools, runReconcile, FINDINGS_METRIC, INCREASED_METRIC, type ReconcileDeps } from './handler';
import { FINDING_CODES } from '../../../../scripts/operations/core-iam-reconcile';

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const NOT_A_TENANT = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-11-18T19:30:00.000Z');

type Rows = Record<string, Array<Record<string, unknown>>>;

function deps(opts: { rows: Rows; groups?: string[]; members?: Record<string, string[]>; previous?: Record<string, number> }) {
  const lines: string[] = [];
  const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
  const doc = {
    send: jest.fn(async (cmd: { constructor: { name: string }; input: Record<string, any> }) => {
      sent.push({ name: cmd.constructor.name, input: cmd.input });
      if (cmd.constructor.name === 'GetCommand') {
        const tenant = cmd.input.Key.tenantId as string;
        return { Item: tenant === NOT_A_TENANT ? undefined : { entityType: 'TENANT' } };
      }
      const tenant = cmd.input.ExpressionAttributeValues[':tenant'] as string;
      const type = cmd.input.ExpressionAttributeValues[':t'] as string;
      return { Items: (opts.rows[`${cmd.input.TableName}|${tenant}|${type}`] ?? []) };
    }),
  };
  const cognito = {
    send: jest.fn(async (cmd: { constructor: { name: string }; input: Record<string, any> }) => {
      sent.push({ name: cmd.constructor.name, input: cmd.input });
      if (cmd.constructor.name === 'ListGroupsCommand') return { Groups: (opts.groups ?? [T1, T2, NOT_A_TENANT, 'admins']).map((GroupName) => ({ GroupName })) };
      if (cmd.constructor.name === 'ListUsersInGroupCommand') {
        return { Users: (opts.members?.[cmd.input.GroupName] ?? []).map((sub) => ({ Username: sub, Enabled: true, Attributes: [{ Name: 'sub', Value: sub }] })) };
      }
      return { Users: [] };
    }),
  };
  const cloudwatch = {
    send: jest.fn(async (cmd: { constructor: { name: string }; input: Record<string, any> }) => {
      sent.push({ name: cmd.constructor.name, input: cmd.input });
      const results = (cmd.input.MetricDataQueries as Array<{ Id: string; MetricStat: { Metric: { Dimensions: Array<{ Value: string }> } } }>).map((q) => {
        const prev = opts.previous?.[q.MetricStat.Metric.Dimensions[0].Value];
        return { Id: q.Id, Values: prev === undefined ? [] : [prev] };
      });
      return { MetricDataResults: results };
    }),
  };
  const d: ReconcileDeps = {
    doc: doc as never, cognito: cognito as never, cloudwatch: cloudwatch as never,
    env: { IDENTITY_TABLE: 'edforge-identity-basic', ACADEMICS_TABLE: 'edforge-academics-basic', USER_POOL_ID: 'pool-1' },
    now: () => NOW,
    writeLine: (l) => lines.push(l),
  };
  return { d, lines, sent, metric: (name: string, check?: string) => lines.map((l) => JSON.parse(l)).find((l) => name in l && (check === undefined || l.Check === check)) };
}

const rows = (): Rows => ({
  // T1: a pending user who has signed in (R2), and a group member with no USER row (R1).
  [`edforge-identity-basic|${T1}|USER`]: [
    { userId: 'u1', status: 'pending', lastLoginAt: '2026-11-01T00:00:00Z' },
    { userId: 'admin-1', globalRole: 'TenantAdmin', status: 'active', createdBy: 'admin-1' },
  ],
  // T2: another pending user who has signed in (R2).
  [`edforge-identity-basic|${T2}|USER`]: [{ userId: 'u2', status: 'pending', lastLoginAt: '2026-11-02T00:00:00Z' }],
});
const members = { [T1]: ['u1', 'admin-1', 'ghost'], [T2]: ['u2'] };

describe('nightly IAM reconciliation (CORE-10.B05)', () => {
  it('checks every tenant group that has a tenant row, and sums each check across tenants', async () => {
    const { d, metric } = deps({ rows: rows(), members });
    const run = await runReconcile(d);
    expect(run.tenants).toBe(2);
    expect(run.totals.R2_PENDING_AFTER_SIGN_IN).toBe(2);
    expect(run.totals.R1_GROUP_MEMBER_WITHOUT_USER).toBe(1);
    expect(metric(FINDINGS_METRIC, 'R2_PENDING_AFTER_SIGN_IN')).toMatchObject({ Check: 'R2_PENDING_AFTER_SIGN_IN', ReconcileFindings: 2 });
    expect(metric(FINDINGS_METRIC, 'R6_ENDED_STAFF_LOGIN_ENABLED')).toMatchObject({ ReconcileFindings: 0 });
  });

  it('#1785: a tenant with its own pool is checked in that pool, and not twice', async () => {
    const T3 = '44444444-4444-4444-8444-444444444444';
    const { d, sent } = deps({ rows: rows(), members });
    const run = await runReconcile({ ...d, tenantPools: async () => new Map([[T3, 'own-pool'], [T2, 'own-pool-2']]) });
    expect(run.tenants).toBe(3);
    const memberCalls = sent.filter((s) => s.name === 'ListUsersInGroupCommand');
    expect(memberCalls.map((s) => `${s.input.GroupName}@${s.input.UserPoolId}`).sort()).toEqual([`${T1}@pool-1`, `${T2}@own-pool-2`, `${T3}@own-pool`]);
  });

  it('#1785: the registry maps tenant to pool; a refused read fails the run', async () => {
    const ssm = { send: jest.fn().mockResolvedValue({ Parameters: [
      { Value: JSON.stringify({ userPoolId: 'shared', appClientId: 'c' }) },
      { Value: JSON.stringify({ userPoolId: 'own', appClientId: 'c', tenantId: T1 }) },
    ] }) };
    expect([...(await registeredTenantPools(ssm)).entries()]).toEqual([[T1, 'own']]);
    const denied = { send: jest.fn().mockRejectedValue(Object.assign(new Error('no'), { name: 'AccessDeniedException' })) };
    await expect(registeredTenantPools(denied)).rejects.toThrow('no');
  });

  it('publishes one ReconcileFindings line per check, under Check, and one increase line', async () => {
    const { d, lines } = deps({ rows: rows(), members });
    await runReconcile(d);
    const parsed = lines.map((l) => JSON.parse(l));
    expect(parsed.filter((l) => FINDINGS_METRIC in l)).toHaveLength(FINDING_CODES.length);
    for (const l of parsed.filter((x) => FINDINGS_METRIC in x)) expect(l._aws.CloudWatchMetrics[0]).toMatchObject({ Namespace: 'EdForge/Core', Dimensions: [['Check']] });
    expect(parsed.filter((l) => INCREASED_METRIC in l)).toEqual([expect.objectContaining({ _aws: expect.objectContaining({ CloudWatchMetrics: [expect.objectContaining({ Dimensions: [[]] })] }) })]);
  });

  it('counts the checks whose total rose since the previous run; the informational R12 never counts', async () => {
    const { d, metric } = deps({ rows: rows(), members, previous: { R2_PENDING_AFTER_SIGN_IN: 1, R1_GROUP_MEMBER_WITHOUT_USER: 1, R12_TENANT_ADMIN: 0 } });
    const run = await runReconcile(d);
    expect(run.increased).toEqual(['R2_PENDING_AFTER_SIGN_IN']);
    expect(metric(INCREASED_METRIC)).toMatchObject({ ReconcileIncreasedChecks: 1 });
  });

  it('the first run, with nothing to compare against, reports no increase', async () => {
    const { d, metric } = deps({ rows: rows(), members });
    await runReconcile(d);
    expect(metric(INCREASED_METRIC)).toMatchObject({ ReconcileIncreasedChecks: 0 });
  });

  it('reads the previous counts from before this run', async () => {
    const { d, sent } = deps({ rows: rows(), members });
    await runReconcile(d);
    const query = sent.find((s) => s.name === 'GetMetricDataCommand')!.input;
    expect((query.EndTime as Date).getTime()).toBeLessThan(NOW.getTime());
    expect((query.StartTime as Date).getTime()).toBe(NOW.getTime() - 36 * 3600_000);
  });

  it('is read-only and its output carries no identifier', async () => {
    const { d, lines, sent } = deps({ rows: rows(), members });
    await runReconcile(d);
    expect(new Set(sent.map((s) => s.name))).toEqual(new Set(['ListGroupsCommand', 'GetCommand', 'QueryCommand', 'ListUsersInGroupCommand', 'GetMetricDataCommand']));
    const out = lines.join('\n');
    for (const id of [T1, T2, 'u1', 'u2', 'admin-1', 'ghost']) expect(out).not.toContain(id);
  });
});
