import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { FinanceReconciliation, parseTenantList, RECONCILIATION_SCHEDULE } from './finance-reconciliation';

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

describe('parseTenantList', () => {
  it('splits on commas and drops blanks and duplicates', () => {
    expect(parseTenantList(undefined)).toEqual([]);
    expect(parseTenantList(' a, ,b,a ')).toEqual(['a', 'b']);
  });
});
