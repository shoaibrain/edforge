import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { TenantTemplateStack } from './tenant-template-stack';

/** CORE-5.B00: the academics worker runs the outbox sweep every five minutes. */
describe('TenantTemplateStack.scheduleOutboxSweep (CORE-5.B00)', () => {
  function build() {
    const stack = new Stack(new App(), 'OutboxSweepHarness', { env: { account: '123456789012', region: 'ap-south-1' } });
    const fn = new lambda.Function(stack, 'Worker', { runtime: lambda.Runtime.NODEJS_22_X, handler: 'index.workerHandler', code: lambda.Code.fromInline('exports.workerHandler = async () => ({})') });
    TenantTemplateStack.scheduleOutboxSweep(stack, fn, 'basic');
    return Template.fromStack(stack);
  }

  it('a five-minute rule targets the worker with { outboxSweep: true }, without EventBridge retries', () => {
    const t = build();
    t.hasResourceProperties('AWS::Events::Rule', {
      ScheduleExpression: 'rate(5 minutes)',
      Targets: [Match.objectLike({ Arn: { 'Fn::GetAtt': [Match.stringLikeRegexp('^Worker'), 'Arn'] }, Input: JSON.stringify({ outboxSweep: true }), RetryPolicy: Match.objectLike({ MaximumRetryAttempts: 0 }) })],
    });
  });

  it('EventBridge may invoke the worker', () => {
    build().hasResourceProperties('AWS::Lambda::Permission', { Action: 'lambda:InvokeFunction', Principal: 'events.amazonaws.com' });
  });

  it('CORE-6.B04: the identity jobs function gets its own sweep rule; the academics rule keeps its id', () => {
    const stack = new Stack(new App(), 'IdentitySweepHarness', { env: { account: '123456789012', region: 'ap-south-1' } });
    const jobs = new lambda.Function(stack, 'IdentityJobs', { runtime: lambda.Runtime.NODEJS_22_X, handler: 'index.jobsHandler', code: lambda.Code.fromInline('exports.jobsHandler = async () => ({})') });
    const worker = new lambda.Function(stack, 'Worker', { runtime: lambda.Runtime.NODEJS_22_X, handler: 'index.workerHandler', code: lambda.Code.fromInline('exports.workerHandler = async () => ({})') });
    expect(TenantTemplateStack.scheduleOutboxSweep(stack, worker, 'basic').node.id).toBe('AcademicsOutboxSweep');
    expect(TenantTemplateStack.scheduleOutboxSweep(stack, jobs, 'basic', 'identity').node.id).toBe('IdentityOutboxSweep');
    Template.fromStack(stack).hasResourceProperties('AWS::Events::Rule', {
      Description: 'identity outbox sweep, basic tier',
      ScheduleExpression: 'rate(5 minutes)',
      Targets: [Match.objectLike({ Arn: { 'Fn::GetAtt': [Match.stringLikeRegexp('^IdentityJobs'), 'Arn'] }, Input: JSON.stringify({ outboxSweep: true }) })],
    });
  });
});
