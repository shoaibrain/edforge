import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { FinanceReconciliation, parseTenantList, RECONCILIATION_SCHEDULE } from './finance-reconciliation';
import { runReconciliation } from './lambda/handler';

const TABLE_ARN = 'arn:aws:dynamodb:ap-south-1:111111111111:table/edforge-finance-basic';

function synth(over: Partial<ConstructorParameters<typeof FinanceReconciliation>[2]> = {}) {
  const stack = new cdk.Stack(new cdk.App(), 'T', { env: { account: '111111111111', region: 'ap-south-1' } });
  new FinanceReconciliation(stack, 'R', {
    tier: 'basic',
    tableName: 'edforge-finance-basic',
    tableArn: TABLE_ARN,
    tenantIds: ['tenant-a', 'tenant-b'],
    scheduleEnabled: false,
    ...over,
  });
  return Template.fromStack(stack);
}

describe('FinanceReconciliation (FIN-9.3)', () => {
  const off = synth();

  it('one daily schedule per tenant, Kathmandu time, carrying only the tenant id', () => {
    off.resourceCountIs('AWS::Scheduler::Schedule', 2);
    for (const tenantId of ['tenant-a', 'tenant-b']) {
      off.hasResourceProperties('AWS::Scheduler::Schedule', Match.objectLike({
        ScheduleExpression: RECONCILIATION_SCHEDULE,
        ScheduleExpressionTimezone: 'Asia/Kathmandu',
        Target: Match.objectLike({ Input: JSON.stringify({ tenantId }) }),
      }));
    }
  });

  it('ships the schedules DISABLED by default and ENABLED only with the flag', () => {
    const states = (t: Template) => Object.values(t.findResources('AWS::Scheduler::Schedule')).map((r) => r.Properties.State);
    expect(states(off)).toEqual(['DISABLED', 'DISABLED']);
    expect(states(synth({ scheduleEnabled: true }))).toEqual(['ENABLED', 'ENABLED']);
  });

  it('no tenant list, no schedule: the function and its role still exist', () => {
    const t = synth({ tenantIds: [] });
    t.resourceCountIs('AWS::Scheduler::Schedule', 0);
    t.hasResourceProperties('AWS::Lambda::Function', Match.objectLike({ FunctionName: 'edforge-finance-basic-reconciliation' }));
  });

  it('creates no CloudWatch alarm', () => {
    off.resourceCountIs('AWS::CloudWatch::Alarm', 0);
    synth({ scheduleEnabled: true }).resourceCountIs('AWS::CloudWatch::Alarm', 0);
  });

  it('its role holds exactly dynamodb:Query on the finance table: no Scan, no write, no index, no other table', () => {
    const roles = off.findResources('AWS::IAM::Role', { Properties: { AssumeRolePolicyDocument: Match.objectLike({ Statement: Match.arrayWith([Match.objectLike({ Principal: { Service: 'lambda.amazonaws.com' } })]) }) } });
    const fnRole = Object.values(roles).find((r) => r.Properties.Policies?.some((p: any) => p.PolicyName === 'FinanceTableReadOnly'));
    expect(fnRole).toBeDefined();
    expect(fnRole!.Properties.Policies).toEqual([
      { PolicyName: 'FinanceTableReadOnly', PolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'dynamodb:Query', Resource: TABLE_ARN }] } },
    ]);
    const dynamoActions = JSON.stringify(off.toJSON()).match(/"dynamodb:[A-Za-z]+"/g) ?? [];
    expect([...new Set(dynamoActions)]).toEqual(['"dynamodb:Query"']);
  });

  it('the function gets the table name and an item budget, and keeps finance logs for 7 years', () => {
    off.hasResourceProperties('AWS::Lambda::Function', Match.objectLike({
      Handler: 'index.handler',
      Timeout: 600,
      Environment: { Variables: { FINANCE_TABLE_NAME: 'edforge-finance-basic', RECONCILIATION_MAX_ITEMS: '100000' } },
    }));
    off.hasResourceProperties('Custom::LogRetention', Match.objectLike({ RetentionInDays: 2557 }));
  });

  it('a schedule id does not move when the tenant list is reordered', () => {
    const ids = (t: Template) => Object.keys(t.findResources('AWS::Scheduler::Schedule')).sort();
    expect(ids(synth({ tenantIds: ['tenant-b', 'tenant-a'] }))).toEqual(ids(off));
  });
});

describe('reconciliation alarm (FIN-9.4)', () => {
  const TOPIC = 'arn:aws:sns:ap-south-1:111111111111:ops';
  const on = synth({ alarmEnabled: true, operatorTopicArn: TOPIC });
  const alarm = () => Object.values(on.findResources('AWS::CloudWatch::Alarm'))[0].Properties;

  it('is created only with the flag: the default synth has no alarm', () => {
    synth().resourceCountIs('AWS::CloudWatch::Alarm', 0);
    on.resourceCountIs('AWS::CloudWatch::Alarm', 1);
    synth({ alarmEnabled: true }).resourceCountIs('AWS::CloudWatch::Alarm', 1);
  });

  it('fires above 0 on violations + truncated over a day, quiet when no run reported, to the ops topic', () => {
    const a = alarm();
    expect(a).toMatchObject({
      AlarmName: 'edforge-finance-reconciliation-basic',
      Threshold: 0,
      EvaluationPeriods: 1,
      ComparisonOperator: 'GreaterThanThreshold',
      TreatMissingData: 'notBreaching',
      AlarmActions: [TOPIC],
    });
    expect(a.Metrics.find((m: any) => m.Expression).Expression).toBe('FILL(violations, 0) + FILL(truncated, 0)');
    expect(synth({ alarmEnabled: true }).findResources('AWS::CloudWatch::Alarm')).not.toHaveProperty('AlarmActions');
  });

  /** What the alarm would read from the handler's EMF lines: Sum of each metric it names, under its exact dimensions. */
  function evaluate(lines: string[]): number {
    const records = lines.map((l) => JSON.parse(l)).filter((l) => l._aws);
    const a = alarm();
    const values = new Map<string, number>();
    for (const m of a.Metrics.filter((x: any) => x.MetricStat)) {
      const { Namespace, MetricName, Dimensions } = m.MetricStat.Metric;
      const want = (Dimensions ?? []).map((d: any) => d.Name).sort().join(',');
      let sum = 0;
      for (const r of records) {
        const def = r._aws.CloudWatchMetrics[0];
        const published = def.Namespace === Namespace && def.Metrics.some((x: any) => x.Name === MetricName)
          && def.Dimensions.some((set: string[]) => [...set].sort().join(',') === want);
        if (published) sum += r[MetricName];
      }
      values.set(m.Id, sum);
    }
    return (values.get('violations') ?? 0) + (values.get('truncated') ?? 0);
  }

  const run = async (items: Record<string, Record<string, unknown>[]>, maxItems = 1000) => {
    const lines: string[] = [];
    const send = jest.fn(async (cmd: any) => {
      const rows = items[cmd.input.ExpressionAttributeValues[':prefix']] ?? [];
      return { Items: rows, ScannedCount: rows.length };
    });
    await runReconciliation('tenant-a', { doc: { send } as any, table: 't', budget: { maxItems, deadline: Number.MAX_SAFE_INTEGER }, write: (l) => lines.push(l) });
    return evaluate(lines);
  };
  const account = { entityType: 'BILLING_ACCOUNT', tenantId: 'tenant-a', accountId: 'a', schoolId: 's', studentId: 'u', balance: 0 };

  it('fires on a seeded violation, and on a truncated run', async () => {
    expect(await run({ 'BILLING_ACCOUNT#': [{ ...account, balance: 100 }] })).toBeGreaterThan(alarm().Threshold);
    expect(await run({ 'BILLING_ACCOUNT#': [account, account] }, 1)).toBeGreaterThan(alarm().Threshold);
  });

  it('stays quiet on clean books', async () => {
    expect(await run({ 'BILLING_ACCOUNT#': [account] })).toBe(0);
  });
});

describe('parseTenantList', () => {
  it('splits on commas and drops blanks and duplicates', () => {
    expect(parseTenantList(undefined)).toEqual([]);
    expect(parseTenantList(' a, ,b,a ')).toEqual(['a', 'b']);
  });
});
