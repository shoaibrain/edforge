import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as fs from 'fs';
import * as path from 'path';
import { FinanceErrorRateAlarm, FINANCE_DOMAIN_ERROR_METRIC, FINANCE_NAMESPACE, FINANCE_SERVER_ERROR_METRIC } from './finance-alarms';

const FILTER = path.join(__dirname, '../../application/microservices/finance/src/common/filters/finance-exception.filter.ts');

/** The records the filter writes (finance-exception.filter.spec.ts pins the same shape on the service side). */
const record = (metric: string, dims: string[]) =>
  JSON.stringify({ _aws: { Timestamp: 0, CloudWatchMetrics: [{ Namespace: 'EdForge/Finance', Dimensions: [dims, []], Metrics: [{ Name: metric, Unit: 'Count' }] }] }, [metric]: 1 });
const serverErrorEmf = () => record('FinanceServerError', ['HttpStatus']);
const domainErrorEmf = () => record('FinanceDomainError', ['Code']);

function synth(operatorTopicArn?: string) {
  const stack = new cdk.Stack(new cdk.App(), 'T', { env: { account: '111111111111', region: 'ap-south-1' } });
  new FinanceErrorRateAlarm(stack, 'A', { tier: 'basic', operatorTopicArn });
  return Object.values(Template.fromStack(stack).findResources('AWS::CloudWatch::Alarm'))[0].Properties;
}

/** What the alarm would compute for one 5-minute period from the filter's EMF lines. */
function evaluate(alarm: any, lines: string[]): number {
  const records = lines.map((l) => JSON.parse(l));
  const sums: Record<string, number> = {};
  for (const m of alarm.Metrics.filter((x: any) => x.MetricStat)) {
    const { Namespace, MetricName, Dimensions } = m.MetricStat.Metric;
    expect(Dimensions ?? []).toEqual([]);
    sums[m.Id] = records
      .filter((r) => r._aws.CloudWatchMetrics[0].Namespace === Namespace && MetricName in r && r._aws.CloudWatchMetrics[0].Dimensions.some((d: string[]) => d.length === 0))
      .reduce((s, r) => s + r[MetricName], 0);
  }
  const spike = Number(/> (\d+), 1, 0\)$/.exec(alarm.Metrics.find((x: any) => x.Expression).Expression)![1]);
  return sums.server > 0 || sums.domain > spike ? 1 : 0;
}

describe('FinanceErrorRateAlarm (FIN-9.10)', () => {
  it('reads the names the finance service emits', () => {
    const src = fs.readFileSync(FILTER, 'utf8');
    expect(src).toContain(`FINANCE_METRIC_NAMESPACE = '${FINANCE_NAMESPACE}'`);
    expect(src).toContain(`FINANCE_SERVER_ERROR_METRIC = '${FINANCE_SERVER_ERROR_METRIC}'`);
    expect(src).toContain(`FINANCE_DOMAIN_ERROR_METRIC = '${FINANCE_DOMAIN_ERROR_METRIC}'`);
  });

  it('one alarm: any 5xx, or a domain-error spike, in 5 minutes, to the ops topic when set', () => {
    const a = synth('arn:aws:sns:ap-south-1:111111111111:ops');
    expect(a).toMatchObject({
      AlarmName: 'edforge-finance-error-rate-basic', Threshold: 0, EvaluationPeriods: 1,
      ComparisonOperator: 'GreaterThanThreshold', TreatMissingData: 'notBreaching', AlarmActions: ['arn:aws:sns:ap-south-1:111111111111:ops'],
    });
    expect(a.Metrics.find((m: any) => m.Expression).Expression).toBe('IF(FILL(server, 0) > 0 OR FILL(domain, 0) > 25, 1, 0)');
    expect(synth().AlarmActions).toBeUndefined();
  });

  it('fires on one seeded 5xx and on a seeded spike of refusals; stays quiet on a few refusals', () => {
    const a = synth();
    expect(evaluate(a, [serverErrorEmf()])).toBe(1);
    expect(evaluate(a, Array.from({ length: 26 }, () => domainErrorEmf()))).toBe(1);
    expect(evaluate(a, Array.from({ length: 25 }, () => domainErrorEmf()))).toBe(0);
  });

  it('the tenant stack creates it only with its own flag, CDK_PARAM_FINANCE_ERROR_RATE_ALARM=true', () => {
    const src = fs.readFileSync(path.join(__dirname, 'tenant-template-stack.ts'), 'utf8');
    expect(src).toMatch(/if \(process\.env\.CDK_PARAM_FINANCE_ERROR_RATE_ALARM === "true"\) \{\s*new FinanceErrorRateAlarm\(/);
    expect(src.match(/new FinanceErrorRateAlarm\(/g)).toHaveLength(1);
  });

  it('each flag-gated finance alarm has its own flag: one flag never creates two alarms', () => {
    const src = fs.readFileSync(path.join(__dirname, 'tenant-template-stack.ts'), 'utf8');
    expect(src).toContain('alarmEnabled: process.env.CDK_PARAM_FINANCE_RECONCILIATION_ALARM === "true"');
    expect(src).not.toContain('CDK_PARAM_FINANCE_ALARMS');
  });
});
