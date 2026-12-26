import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { OperatorWatch } from './operator-watch';

describe('OperatorWatch', () => {
  const stack = new cdk.Stack(new cdk.App(), 'OperatorWatchHarness', { env: { account: '123456789012', region: 'ap-south-1' } });
  new OperatorWatch(stack, 'Watch', { tier: 'BASIC', operatorTopicArn: 'arn:aws:sns:ap-south-1:123456789012:ops', urls: ['https://app.example.test'] });
  const t = Template.fromStack(stack);

  it('runs the three checks on their own schedules and adds no alarm', () => {
    t.resourceCountIs('AWS::Scheduler::Schedule', 3);
    t.resourceCountIs('AWS::CloudWatch::Alarm', 0);
    t.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'edforge-operator-watch-basic',
      Environment: { Variables: Match.objectLike({ UPTIME_URLS: 'https://app.example.test', NIGHTLY_FUNCTIONS: Match.stringLikeRegexp('edforge-academics-basic-reconcile') }) },
    });
  });

  it('adds no permission beyond reading metrics and publishing to the one topic', () => {
    const actions = Object.values(t.findResources('AWS::IAM::Policy'))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement)
      .flatMap((st: any) => [st.Action].flat())
      .filter((a: string) => !a.startsWith('logs:')); // CDK's log-retention helper
    expect(actions.sort()).toEqual(['cloudwatch:GetMetricData', 'lambda:InvokeFunction', 'lambda:InvokeFunction', 'lambda:InvokeFunction', 'sns:Publish']);
  });
});
