import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { TenantTemplateStack } from './tenant-template-stack';

/** CORE-13.B08: identity's UserEmailChanged events reach the academics worker, with retries and a DLQ. */
describe('TenantTemplateStack.routeUserEmailChanged (CORE-13.B08)', () => {
  function build() {
    const stack = new Stack(new App(), 'UserEmailChangedHarness', { env: { account: '123456789012', region: 'ap-south-1' } });
    const fn = new lambda.Function(stack, 'AcademicsWorker', { runtime: lambda.Runtime.NODEJS_22_X, handler: 'index.workerHandler', code: lambda.Code.fromInline('exports.workerHandler = async () => ({})') });
    TenantTemplateStack.routeUserEmailChanged(stack, 'sbt-bus', fn, 'BASIC');
    return Template.fromStack(stack);
  }

  it('a rule matches only identity UserEmailChanged and targets the academics worker', () => {
    build().hasResourceProperties('AWS::Events::Rule', {
      Name: 'edforge-user-email-changed-basic',
      EventBusName: 'sbt-bus',
      EventPattern: { source: ['edforge.identity-service'], 'detail-type': ['UserEmailChanged'] },
      Targets: [Match.objectLike({
        Arn: { 'Fn::GetAtt': [Match.stringLikeRegexp('^AcademicsWorker'), 'Arn'] },
        RetryPolicy: { MaximumEventAgeInSeconds: 7200, MaximumRetryAttempts: 8 },
        DeadLetterConfig: { Arn: { 'Fn::GetAtt': [Match.stringLikeRegexp('^UserEmailChangedDlq'), 'Arn'] } },
      })],
    });
  });

  it('EventBridge may invoke the worker; the DLQ keeps 14 days', () => {
    const t = build();
    t.hasResourceProperties('AWS::Lambda::Permission', { Action: 'lambda:InvokeFunction', Principal: 'events.amazonaws.com' });
    t.hasResourceProperties('AWS::SQS::Queue', { QueueName: 'edforge-academics-events-dlq-basic', MessageRetentionPeriod: 1209600 });
  });

  it('an event the function fails on is kept in the same queue', () => {
    build().hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
      DestinationConfig: { OnFailure: { Destination: { 'Fn::GetAtt': [Match.stringLikeRegexp('^UserEmailChangedDlq'), 'Arn'] } } },
    });
  });
});
