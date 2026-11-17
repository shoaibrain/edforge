import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as fs from 'fs';
import * as path from 'path';
import { iamFailureLine, IAM_FAILURE_METRICS } from '../../application/libs/common-utils/src/iam-metrics';
import { CoreIamAlarm, CORE_NAMESPACE, FOREIGN_USER_SKIPPED_METRIC, IAM_FAILURE_ROLLUP_METRIC, OUTBOX_OVERDUE_METRIC, RECONCILE_INCREASE_METRIC } from './core-iam-alarm';
import { INCREASED_METRIC, NAMESPACE as RECONCILE_NAMESPACE } from '../core-reconcile/lambda/handler';

function synth(operatorTopicArn?: string) {
  const stack = new cdk.Stack(new cdk.App(), 'T', { env: { account: '111111111111', region: 'ap-south-1' } });
  new CoreIamAlarm(stack, 'A', { tier: 'basic', operatorTopicArn });
  return Object.values(Template.fromStack(stack).findResources('AWS::CloudWatch::Alarm'))[0].Properties;
}

/** What the alarm computes for one 5-minute period from the EMF lines the services write. */
function evaluate(alarm: any, lines: string[]): number {
  const records = lines.map((l) => JSON.parse(l));
  const values: Record<string, number> = {};
  for (const m of alarm.Metrics.filter((x: any) => x.MetricStat)) {
    const { Namespace, MetricName, Dimensions } = m.MetricStat.Metric;
    const want = Object.fromEntries((Dimensions ?? []).map((d: any) => [d.Name, d.Value]));
    const matching = records.filter((r) => {
      const block = r._aws.CloudWatchMetrics[0];
      const dimSets: string[][] = block.Dimensions;
      return block.Namespace === Namespace && MetricName in r &&
        dimSets.some((set) => set.length === Object.keys(want).length && set.every((k) => r[k] === want[k]));
    }).map((r) => r[MetricName] as number);
    values[m.Id] = m.MetricStat.Stat === 'Maximum' ? Math.max(0, ...matching) : matching.reduce((s, v) => s + v, 0);
  }
  const limit = Number(/> (\d+), 1, 0\)$/.exec(alarm.Metrics.find((x: any) => x.Expression).Expression)![1]);
  return values.identityFailures + values.academicsFailures + values.foreignUsers + values.reconcileIncrease > 0 || values.identityOverdue > limit || values.academicsOverdue > limit ? 1 : 0;
}

const overdue = (service: string, seconds: number) => JSON.stringify({
  _aws: { Timestamp: 0, CloudWatchMetrics: [{ Namespace: 'EdForge/Core', Dimensions: [['Service']], Metrics: [{ Name: 'OutboxOverdueSeconds', Unit: 'Seconds' }] }] },
  Service: service, OutboxOverdueSeconds: seconds,
});
const foreign = () => JSON.stringify({
  _aws: { Timestamp: 0, CloudWatchMetrics: [{ Namespace: 'EdForge/Core', Dimensions: [[]], Metrics: [{ Name: 'LifecycleForeignUserSkipped', Unit: 'Count' }] }] },
  LifecycleForeignUserSkipped: 1,
});

const increase = (checks: number) => JSON.stringify({
  _aws: { Timestamp: 0, CloudWatchMetrics: [{ Namespace: 'EdForge/Core', Dimensions: [[]], Metrics: [{ Name: 'ReconcileIncreasedChecks', Unit: 'Count' }] }] },
  ReconcileIncreasedChecks: checks,
});

describe('CoreIamAlarm (CORE-10.B04; reconciliation CORE-10.B05)', () => {
  it('reads the names the services emit', () => {
    const lib = (f: string) => fs.readFileSync(path.join(__dirname, '../../application/libs/common-utils/src', f), 'utf8');
    expect(lib('iam-metrics.ts')).toContain(`IAM_FAILURE_ROLLUP = '${IAM_FAILURE_ROLLUP_METRIC}'`);
    expect(lib('outbox.ts')).toContain(`Name: '${OUTBOX_OVERDUE_METRIC}'`);
    expect(lib('flag-enforcement.ts')).toContain(`CORE_METRIC_NAMESPACE = '${CORE_NAMESPACE}'`);
    expect(fs.readFileSync(path.join(__dirname, '../bootstrap-template/lambda/tenant-lifecycle/deprovisioner.ts'), 'utf8')).toContain(`Name: '${FOREIGN_USER_SKIPPED_METRIC}'`);
    expect([RECONCILE_NAMESPACE, INCREASED_METRIC]).toEqual([CORE_NAMESPACE, RECONCILE_INCREASE_METRIC]);
  });

  it('one alarm, 5 minutes, to the ops topic when set', () => {
    const a = synth('arn:aws:sns:ap-south-1:111111111111:ops');
    expect(a).toMatchObject({
      AlarmName: 'edforge-core-iam-basic', Threshold: 0, EvaluationPeriods: 1,
      ComparisonOperator: 'GreaterThanThreshold', TreatMissingData: 'notBreaching', AlarmActions: ['arn:aws:sns:ap-south-1:111111111111:ops'],
    });
    expect(a.Metrics.filter((m: any) => m.MetricStat)).toHaveLength(6);
    expect(synth().AlarmActions).toBeUndefined();
  });

  it.each(IAM_FAILURE_METRICS.flatMap((m) => [[m, 'identity'], [m, 'academics']] as const))('fires on one %s in %s', (metric, service) => {
    expect(evaluate(synth(), [iamFailureLine(metric, service)])).toBe(1);
  });

  it('fires on a foreign user skipped, on reconciliation drift that grew, and on an outbox 15 minutes overdue; stays quiet otherwise', () => {
    const a = synth();
    expect(evaluate(a, [foreign()])).toBe(1);
    expect(evaluate(a, [increase(1)])).toBe(1);
    expect(evaluate(a, [increase(0)])).toBe(0);
    expect(evaluate(a, [overdue('academics', 901)])).toBe(1);
    expect(evaluate(a, [overdue('identity', 901)])).toBe(1);
    expect(evaluate(a, [overdue('identity', 600), overdue('academics', 0)])).toBe(0);
    expect(evaluate(a, [])).toBe(0);
  });

  it('the tenant stack creates it only with its own flag, CDK_PARAM_CORE_IAM_ALARM=true', () => {
    const src = fs.readFileSync(path.join(__dirname, 'tenant-template-stack.ts'), 'utf8');
    expect(src).toMatch(/if \(process\.env\.CDK_PARAM_CORE_IAM_ALARM === "true"\) \{\s*new CoreIamAlarm\(/);
    expect(src.match(/new CoreIamAlarm\(/g)).toHaveLength(1);
  });
});
