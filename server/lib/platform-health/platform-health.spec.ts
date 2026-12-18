import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { PlatformHealthCheck, PLATFORM_HEALTH_SCHEDULE, PLATFORM_HEALTH_TIMEZONE } from './platform-health';

const TOPIC = 'arn:aws:sns:ap-south-1:111111111111:edforge-alerts-operator';

function synth() {
  const stack = new cdk.Stack(new cdk.App(), 'T', { env: { account: '111111111111', region: 'ap-south-1' } });
  new PlatformHealthCheck(stack, 'H', { tier: 'BASIC', operatorTopicArn: TOPIC });
  return Template.fromStack(stack);
}

describe('PlatformHealthCheck (#1522 B)', () => {
  it('runs nightly at 02:00 Asia/Kathmandu', () => {
    synth().hasResourceProperties('AWS::Scheduler::Schedule', {
      ScheduleExpression: PLATFORM_HEALTH_SCHEDULE,
      ScheduleExpressionTimezone: PLATFORM_HEALTH_TIMEZONE,
      State: 'ENABLED',
    });
  });

  it('is named for the tier and knows the operator topic', () => {
    synth().hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'edforge-platform-health-basic',
      Environment: { Variables: { OPERATOR_TOPIC_ARN: TOPIC, ENVIRONMENT_LABEL: 'basic' } },
    });
  });

  it('its role is read-only plus one publish to the operator topic', () => {
    const t = synth();
    const policies = Object.values(t.findResources('AWS::IAM::Policy'))
      .filter((p: any) => p.Properties.PolicyDocument.Statement.some((s: any) => s.Sid === 'ListTriggers'));
    expect(policies).toHaveLength(1);
    const statements = (policies[0] as any).Properties.PolicyDocument.Statement;
    const actions = statements.flatMap((s: any) => [].concat(s.Action)).sort();
    expect(actions).toEqual(['dynamodb:DescribeTable', 'dynamodb:ListTables', 'lambda:ListEventSourceMappings', 'sns:Publish']);
    const publish = statements.find((s: any) => s.Sid === 'EmailOperator');
    expect(publish.Resource).toBe(TOPIC);
    const describe = statements.find((s: any) => s.Sid === 'DescribeTables');
    expect(JSON.stringify(describe.Resource)).toContain('table/edforge-*');
  });

  it('adds no CloudWatch alarm (the alarm budget is full)', () => {
    expect(Object.keys(synth().findResources('AWS::CloudWatch::Alarm'))).toHaveLength(0);
  });
});
