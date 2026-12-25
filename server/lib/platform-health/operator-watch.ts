import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import * as path from 'path';
import { ScheduledTarget } from '../cdk-patterns/scheduled-target';

export interface OperatorWatchProps {
  readonly tier: string;
  readonly operatorTopicArn: string;
  /** Public URLs that must answer below 500. */
  readonly urls: readonly string[];
}

/** Site check every 10 minutes and finance-job check hourly; both email from code, so no alarm is added. */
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
      environment: { OPERATOR_TOPIC_ARN: props.operatorTopicArn, ENVIRONMENT_LABEL: tier, UPTIME_URLS: props.urls.join(',') },
      description: 'Emails the operator topic when the web app does not answer or a finance timer fails.',
    });
    // GetMetricData has no resource-level scoping.
    fn.addToRolePolicy(new iam.PolicyStatement({ sid: 'ReadJobMetrics', actions: ['cloudwatch:GetMetricData'], resources: ['*'] }));
    fn.addToRolePolicy(new iam.PolicyStatement({ sid: 'EmailOperator', actions: ['sns:Publish'], resources: [props.operatorTopicArn] }));

    new ScheduledTarget(this, 'Site', { fn, schedule: 'rate(10 minutes)', input: { check: 'site' }, description: 'Web app answering' });
    new ScheduledTarget(this, 'Jobs', { fn, schedule: 'cron(10 * * * ? *)', input: { check: 'jobs' }, description: 'Finance timers that failed in the last hour' });
  }
}
