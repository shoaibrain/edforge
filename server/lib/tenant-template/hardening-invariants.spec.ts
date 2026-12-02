/**
 * Hardening invariants unit suite (DR-001 / DR-007 / PR 2):
 *   - EcsDynamoDB enables Point-in-Time Recovery (PITR) and RemovalPolicy.RETAIN.
 *   - TenantTemplateStack.attachOperatorTopicAction wires both AlarmActions and
 *     OKActions to the operator SNS topic (used by ResultBatchLambdaErrorsAlarm).
 *   - EventDlqStack wires AlarmActions to the operator SNS topic when
 *     alarmTopicArn is supplied, and control-plane-stack passes
 *     CDK_PARAM_OPERATOR_TOPIC_ARN.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import { EcsDynamoDB } from './ecs-dynamodb';
import { TenantTemplateStack } from './tenant-template-stack';
import { EventDlqStack } from '../shared-infra/event-dlq-stack';

describe('Staging & Production hardening invariants (DR-001 / DR-007)', () => {
  const ACCOUNT = '111111111111';
  const REGION = 'ap-south-1';
  const TOPIC_ARN = `arn:aws:sns:${REGION}:${ACCOUNT}:edforge-alerts-operator`;

  it('EcsDynamoDB enables Point-in-Time Recovery (PITR) and retains the table on delete', () => {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, 'DdbPitrHarness', { env: { account: ACCOUNT, region: REGION } });
    new EcsDynamoDB(stack, 'identityStorage', {
      name: 'identity',
      partitionKey: 'tenantId',
      sortKey: 'entityKey',
      tableName: 'edforge-identity-basic',
      tenantName: 'basic',
    });

    const template = Template.fromStack(stack);
    template.hasResource('AWS::DynamoDB::Table', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: Match.objectLike({
        PointInTimeRecoverySpecification: {
          PointInTimeRecoveryEnabled: true,
        },
      }),
    });
  });

  it('TenantTemplateStack.attachOperatorTopicAction attaches AlarmActions and OKActions when topic ARN is provided', () => {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, 'ResultBatchAlarmHarness', { env: { account: ACCOUNT, region: REGION } });
    const alarm = new cloudwatch.Alarm(stack, 'ResultBatchLambdaErrorsAlarm', {
      alarmName: 'edforge-result-batch-basic',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/Lambda',
        metricName: 'Errors',
        statistic: 'Sum',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 1,
      evaluationPeriods: 1,
    });

    TenantTemplateStack.attachOperatorTopicAction(stack, alarm, 'ResultBatchOperatorTopicRef', TOPIC_ARN);

    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'edforge-result-batch-basic',
      AlarmActions: [TOPIC_ARN],
      OKActions: [TOPIC_ARN],
    });
  });

  it('TenantTemplateStack.attachOperatorTopicAction is a no-op when topic ARN is unset', () => {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, 'ResultBatchNoTopicHarness', { env: { account: ACCOUNT, region: REGION } });
    const alarm = new cloudwatch.Alarm(stack, 'ResultBatchLambdaErrorsAlarm', {
      alarmName: 'edforge-result-batch-basic',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/Lambda',
        metricName: 'Errors',
        statistic: 'Sum',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 1,
      evaluationPeriods: 1,
    });

    TenantTemplateStack.attachOperatorTopicAction(stack, alarm, 'ResultBatchOperatorTopicRef', undefined);

    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'edforge-result-batch-basic',
      AlarmActions: Match.absent(),
      OKActions: Match.absent(),
    });
  });

  it('EventDlqStack wires AlarmActions to operator SNS topic and control-plane-stack passes CDK_PARAM_OPERATOR_TOPIC_ARN', () => {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, 'EventDlqHarness', { env: { account: ACCOUNT, region: REGION } });
    new EventDlqStack(stack, 'EventDLQ', {
      eventBusName: 'default',
      environment: 'prod',
      alarmTopicArn: TOPIC_ARN,
    });

    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'edforge-event-dlq-messages-prod',
      AlarmActions: [TOPIC_ARN],
    });

    const cpSource = fs.readFileSync(
      path.join(__dirname, '../bootstrap-template/control-plane-stack.ts'),
      'utf8',
    );
    expect(cpSource).toContain('alarmTopicArn: process.env.CDK_PARAM_OPERATOR_TOPIC_ARN');
  });
});
