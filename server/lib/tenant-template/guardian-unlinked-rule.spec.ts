import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { TenantTemplateStack } from './tenant-template-stack';

/** CORE-5.B14: academics' GuardianUnlinked events reach the identity jobs function, with retries and a DLQ. */
describe('TenantTemplateStack.routeGuardianUnlinked (CORE-5.B14)', () => {
  function build() {
    const stack = new Stack(new App(), 'GuardianUnlinkedHarness', { env: { account: '123456789012', region: 'ap-south-1' } });
    const fn = new lambda.Function(stack, 'IdentityJobs', { runtime: lambda.Runtime.NODEJS_22_X, handler: 'index.jobsHandler', code: lambda.Code.fromInline('exports.jobsHandler = async () => ({})') });
    TenantTemplateStack.routeGuardianUnlinked(stack, 'sbt-bus', fn, 'BASIC');
    return Template.fromStack(stack);
  }

  it('a rule on the domain-event bus matches only academics GuardianUnlinked and PortalAccessChanged (CORE-11.B01) and targets the identity jobs function', () => {
    build().hasResourceProperties('AWS::Events::Rule', {
      Name: 'edforge-guardian-unlinked-basic',
      EventBusName: 'sbt-bus',
      EventPattern: { source: ['edforge.academics-service'], 'detail-type': ['GuardianUnlinked', 'PortalAccessChanged'] },
      Targets: [Match.objectLike({
        Arn: { 'Fn::GetAtt': [Match.stringLikeRegexp('^IdentityJobs'), 'Arn'] },
        RetryPolicy: { MaximumEventAgeInSeconds: 7200, MaximumRetryAttempts: 8 },
        DeadLetterConfig: { Arn: { 'Fn::GetAtt': [Match.stringLikeRegexp('^GuardianUnlinkedDlq'), 'Arn'] } },
      })],
    });
  });

  it('EventBridge may invoke the function; the DLQ keeps 14 days', () => {
    const t = build();
    t.hasResourceProperties('AWS::Lambda::Permission', { Action: 'lambda:InvokeFunction', Principal: 'events.amazonaws.com' });
    t.hasResourceProperties('AWS::SQS::Queue', { QueueName: 'edforge-identity-events-dlq-basic', MessageRetentionPeriod: 1209600 });
  });

  it('an event the function fails on is kept in the same queue', () => {
    build().hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
      DestinationConfig: { OnFailure: { Destination: { 'Fn::GetAtt': [Match.stringLikeRegexp('^GuardianUnlinkedDlq'), 'Arn'] } } },
    });
  });
});
