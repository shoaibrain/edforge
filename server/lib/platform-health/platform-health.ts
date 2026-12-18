import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import * as path from 'path';
import { ScheduledTarget } from '../cdk-patterns/scheduled-target';

export interface PlatformHealthCheckProps {
  readonly tier: string;
  /** The operator alert topic (edforge-alerts-operator); the check emails it on a problem. */
  readonly operatorTopicArn: string;
}

/** 02:00 Asia/Kathmandu: after the nightly jobs, before the school day. */
export const PLATFORM_HEALTH_SCHEDULE = 'cron(0 2 * * ? *)';
export const PLATFORM_HEALTH_TIMEZONE = 'Asia/Kathmandu';

/**
 * #1522 B — nightly read-only check that every `edforge-` SQS trigger is
 * Enabled and every `edforge-` table is ACTIVE with its KMS key reachable.
 * Problems go to the operator topic from code, so no alarm is added.
 *
 * Its own small function rather than a branch in a service worker: the check
 * must still run when a worker's own trigger or table is broken, and the
 * account-wide list permission it needs stays off every role that holds
 * tenant data.
 */
export class PlatformHealthCheck extends Construct {
  public readonly fn: lambdaNodejs.NodejsFunction;

  constructor(scope: Construct, id: string, props: PlatformHealthCheckProps) {
    super(scope, id);
    const { region, account } = cdk.Stack.of(this);
    const tier = props.tier.toLowerCase();

    this.fn = new lambdaNodejs.NodejsFunction(this, 'Function', {
      functionName: `edforge-platform-health-${tier}`,
      runtime: lambda.Runtime.NODEJS_22_X,
      entry: path.join(__dirname, 'lambda/handler.ts'),
      handler: 'handler',
      memorySize: 256,
      timeout: cdk.Duration.minutes(2),
      logRetention: logs.RetentionDays.ONE_MONTH,
      environment: { OPERATOR_TOPIC_ARN: props.operatorTopicArn, ENVIRONMENT_LABEL: tier },
      description: '#1522 B: nightly read-only check of edforge SQS triggers and tables; emails the operator topic on a problem.',
    });

    this.fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ListTriggers',
      // ListEventSourceMappings and ListTables have no resource-level scoping.
      actions: ['lambda:ListEventSourceMappings', 'dynamodb:ListTables'],
      resources: ['*'],
    }));
    this.fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'DescribeTables',
      actions: ['dynamodb:DescribeTable'],
      resources: [`arn:aws:dynamodb:${region}:${account}:table/edforge-*`],
    }));
    this.fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'EmailOperator',
      actions: ['sns:Publish'],
      resources: [props.operatorTopicArn],
    }));

    new ScheduledTarget(this, 'Nightly', {
      fn: this.fn,
      schedule: PLATFORM_HEALTH_SCHEDULE,
      timezone: PLATFORM_HEALTH_TIMEZONE,
      description: '#1522 B nightly platform health check',
    });
  }
}
