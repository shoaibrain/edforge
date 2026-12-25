import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { OperatorWatch } from './operator-watch';

describe('OperatorWatch', () => {
  const stack = new cdk.Stack(new cdk.App(), 'OperatorWatchHarness', { env: { account: '123456789012', region: 'ap-south-1' } });
  new OperatorWatch(stack, 'Watch', { tier: 'BASIC', operatorTopicArn: 'arn:aws:sns:ap-south-1:123456789012:ops', urls: ['https://app.example.test'] });
  const t = Template.fromStack(stack);

  it('runs the two checks on their own schedules and adds no alarm', () => {
    t.resourceCountIs('AWS::Scheduler::Schedule', 2);
    t.resourceCountIs('AWS::CloudWatch::Alarm', 0);
    t.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'edforge-operator-watch-basic',
      Environment: { Variables: Match.objectLike({ UPTIME_URLS: 'https://app.example.test' }) },
    });
  });
});
