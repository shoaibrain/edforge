import * as cdk from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as fs from 'fs';
import * as path from 'path';
import { ALARM_METRIC_LIMIT, FunctionsErrorsAlarm } from './finance-schedules';
import { TenantTemplateStack } from './tenant-template-stack';
import { TENANT_API_LAMBDA_NAME } from '../shared-infra/api-gateway-lambda';

/**
 * D6 — one alarm over every service function's Errors and API-B's 5XXError,
 * notifying the operator topic; the tenant stack is too heavy to synth here,
 * so the construct is tested directly and the stack's wiring by its source.
 */
const TOPIC = 'arn:aws:sns:ap-south-1:111111111111:edforge-alerts-operator';

function stack() {
  return new cdk.Stack(new cdk.App(), 'T', { env: { account: '111111111111', region: 'ap-south-1' } });
}
const fn = (scope: cdk.Stack, id: string) =>
  new lambda.Function(scope, id, { runtime: lambda.Runtime.NODEJS_22_X, handler: 'i.h', code: lambda.Code.fromInline('x') });
const api5xx = () => new cloudwatch.Metric({ namespace: 'AWS/ApiGateway', metricName: '5XXError', dimensionsMap: { ApiName: TENANT_API_LAMBDA_NAME }, statistic: 'Sum', period: cdk.Duration.minutes(5) });

describe('service functions errors alarm (D6)', () => {
  const saved = process.env.CDK_PARAM_OPERATOR_TOPIC_ARN;
  afterEach(() => {
    if (saved === undefined) delete process.env.CDK_PARAM_OPERATOR_TOPIC_ARN;
    else process.env.CDK_PARAM_OPERATOR_TOPIC_ARN = saved;
  });

  it('sums the three services\' function errors and the API 5xx in one alarm that notifies the operator topic', () => {
    process.env.CDK_PARAM_OPERATOR_TOPIC_ARN = TOPIC;
    const s = stack();
    new FunctionsErrorsAlarm(s, 'A', {
      alarmName: 'edforge-service-functions-errors-basic',
      description: 'd',
      functions: { identity: fn(s, 'Id'), academics: fn(s, 'Ac'), finance: fn(s, 'Fi') },
      metrics: { api5xx: api5xx() },
    });
    const t = Template.fromStack(s);
    t.resourceCountIs('AWS::CloudWatch::Alarm', 1);
    t.hasResourceProperties('AWS::CloudWatch::Alarm', Match.objectLike({
      AlarmName: 'edforge-service-functions-errors-basic',
      AlarmActions: [TOPIC],
      OKActions: [TOPIC],
      Metrics: Match.arrayWith([
        Match.objectLike({ Expression: 'FILL(identity, 0) + FILL(academics, 0) + FILL(finance, 0) + FILL(api5xx, 0)' }),
        Match.objectLike({
          Id: 'api5xx',
          MetricStat: Match.objectLike({
            Metric: Match.objectLike({ Namespace: 'AWS/ApiGateway', MetricName: '5XXError', Dimensions: [{ Name: 'ApiName', Value: 'TenantAPILambda' }] }),
            Stat: 'Sum',
          }),
        }),
      ]),
    }));
  });

  it('deploys without actions when the operator topic is unset', () => {
    delete process.env.CDK_PARAM_OPERATOR_TOPIC_ARN;
    const s = stack();
    new FunctionsErrorsAlarm(s, 'A', {
      alarmName: 'edforge-service-functions-errors-basic',
      description: 'd',
      functions: { identity: fn(s, 'Id') },
      metrics: { api5xx: api5xx() },
    });
    const alarm = Object.values(Template.fromStack(s).findResources('AWS::CloudWatch::Alarm'))[0] as { Properties: Record<string, unknown> };
    expect(alarm.Properties.AlarmActions).toBeUndefined();
    expect(alarm.Properties.OKActions).toBeUndefined();
  });

  it('refuses more metrics than one alarm can read', () => {
    const s = stack();
    const functions = Object.fromEntries(Array.from({ length: ALARM_METRIC_LIMIT }, (_, i) => [`f${i}`, fn(s, `F${i}`)]));
    expect(() => new FunctionsErrorsAlarm(s, 'A', { alarmName: 'x', description: 'd', functions, metrics: { api5xx: api5xx() } }))
      .toThrow(/11 metrics, more than the 10/);
  });

  it('the tenant stack feeds identity, academics and finance functions and the API 5xx into it', () => {
    const src = fs.readFileSync(path.join(__dirname, 'tenant-template-stack.ts'), 'utf8');
    expect(src).toContain('serviceErrorFunctions[info.name] = svc.fn;');
    expect(src).toContain('serviceErrorFunctions.identityjobs = identityJobs.fn;');
    expect(src).toContain('serviceErrorFunctions.academicsworker = worker.fn;');
    expect(src).toContain('functions: serviceErrorFunctions,');
    expect(src).toContain('dimensionsMap: { ApiName: TENANT_API_LAMBDA_NAME }');
    expect(src).not.toContain('FinanceFunctionsErrorsAlarm');
  });
});

describe('TenantTemplateStack.checkOperatorTopicArn (D6)', () => {
  it('warns when the topic is unset', () => {
    const s = stack();
    TenantTemplateStack.checkOperatorTopicArn(s, undefined);
    Annotations.fromStack(s).hasWarning('*', Match.stringLikeRegexp('CDK_PARAM_OPERATOR_TOPIC_ARN is not set'));
  });

  it('accepts an SNS topic ARN', () => {
    expect(() => TenantTemplateStack.checkOperatorTopicArn(stack(), TOPIC)).not.toThrow();
  });

  it.each(['edforge-alerts-operator', 'arn:aws:sns:<REGION>:<ACCOUNT_ID>:edforge-alerts-operator', 'arn:aws:sqs:ap-south-1:111111111111:q'])(
    'fails the synth for %s',
    (arn) => expect(() => TenantTemplateStack.checkOperatorTopicArn(stack(), arn)).toThrow(/not an SNS topic ARN/),
  );
});
