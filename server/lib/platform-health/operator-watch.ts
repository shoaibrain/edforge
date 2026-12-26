import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import * as path from 'path';
import { ScheduledTarget } from '../cdk-patterns/scheduled-target';
import { PLAN_CLOCK_FUNCTION_NAME } from '../bootstrap-template/plan-clock';
import { DOCUMENT_RETENTION_FUNCTION_NAME } from '../documents/document-retention';
import { serviceFunctionName } from '../utilities/function-names';

/** After the last nightly job (documents retention, 21:15 UTC). */
export const DAILY_CHECK_SCHEDULE = 'cron(0 23 * * ? *)';
/** The queue behind the event dead-letter queue (controlplane-stack, shared-infra/event-dlq-stack.ts). */
export const FINAL_DLQ_NAME = 'edforge-event-final-dlq-prod';

/** Functions that must each succeed once a day. */
export function nightlyFunctions(tier: string): string[] {
  return [
    `edforge-core-reconcile-${tier}`,
    serviceFunctionName('academics', tier, 'reconcile'),
    `edforge-platform-health-${tier}`,
    PLAN_CLOCK_FUNCTION_NAME,
    'edforge-analytics-rollup',
    'edforge-reporting-scheduler',
    DOCUMENT_RETENTION_FUNCTION_NAME,
  ];
}

export interface OperatorWatchProps {
  readonly tier: string;
  readonly operatorTopicArn: string;
  /** Public URLs that must answer below 500. */
  readonly urls: readonly string[];
}

/** Site check every 10 minutes, job check hourly, nightly-job check daily; all email from code, so no alarm is added. */
export class OperatorWatch extends Construct {
  constructor(scope: Construct, id: string, props: OperatorWatchProps) {
    super(scope, id);
    const tier = props.tier.toLowerCase();
    const fn = new lambdaNodejs.NodejsFunction(this, 'Function', {
      functionName: `edforge-operator-watch-${tier}`,
      runtime: lambda.Runtime.NODEJS_22_X,
      entry: path.join(__dirname, 'lambda/watch.ts'),
      handler: 'handler',
      memorySize: 256,
      timeout: cdk.Duration.minutes(2),
      logRetention: logs.RetentionDays.ONE_MONTH,
      environment: { OPERATOR_TOPIC_ARN: props.operatorTopicArn, ENVIRONMENT_LABEL: tier, UPTIME_URLS: props.urls.join(','), NIGHTLY_FUNCTIONS: nightlyFunctions(tier).join(','), FINAL_DLQ_NAME },
      description: 'Emails the operator topic when the web app does not answer or a background job fails or does not run.',
    });
    // GetMetricData has no resource-level scoping.
    fn.addToRolePolicy(new iam.PolicyStatement({ sid: 'ReadJobMetrics', actions: ['cloudwatch:GetMetricData'], resources: ['*'] }));
    fn.addToRolePolicy(new iam.PolicyStatement({ sid: 'EmailOperator', actions: ['sns:Publish'], resources: [props.operatorTopicArn] }));

    new ScheduledTarget(this, 'Site', { fn, schedule: 'rate(10 minutes)', input: { check: 'site' }, description: 'Web app answering' });
    new ScheduledTarget(this, 'Jobs', { fn, schedule: 'cron(10 * * * ? *)', input: { check: 'jobs' }, description: 'Jobs that started failing in the last hour' });
    new ScheduledTarget(this, 'Daily', { fn, schedule: DAILY_CHECK_SCHEDULE, input: { check: 'daily' }, description: 'Whether every nightly job ran' });
  }
}
