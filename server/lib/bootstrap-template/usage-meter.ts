import * as cdk from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as path from 'path';
import { Construct } from 'constructs';
import { PLATFORM_TABLE_NAME } from './platform-table';

/** Must equal ACTIVE_STUDENTS_EVENT_SOURCE / _DETAIL_TYPE in tenant-template/academic-reconcile.ts, which the producer's PutEvents condition uses. */
export const ACTIVE_STUDENTS_SOURCE = 'edforge.academics-reconcile';
export const ACTIVE_STUDENTS_DETAIL_TYPE = 'ActiveStudentsCounted';

export interface UsageMeterProps {
  readonly eventBusName: string;
  readonly table: cdk.aws_dynamodb.ITable;
}

/**
 * #1958 slice 3b — records each tenant's nightly active-student count in the
 * platform table. The function can only PutItem on that table; the rule
 * matches the producer's source and detail-type, which only the academics
 * reconcile role may put.
 */
export class UsageMeter extends Construct {
  public readonly fn: lambda.Function;
  /** Events that failed after their retries; its depth feeds the control-plane errors alarm (analytics-stack). */
  public readonly dlq: sqs.Queue;

  constructor(scope: Construct, id: string, props: UsageMeterProps) {
    super(scope, id);

    this.fn = new lambdaNodejs.NodejsFunction(this, 'Fn', {
      functionName: 'edforge-usage-meter',
      runtime: lambda.Runtime.NODEJS_22_X,
      entry: path.join(__dirname, 'lambda/usage-meter.ts'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(30),
      memorySize: 128,
      logRetention: logs.RetentionDays.ONE_MONTH,
      description: '#1958 — records the nightly active-student count per tenant in the platform table.',
      environment: { PLATFORM_TABLE_NAME },
    });
    this.fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'WriteUsageRows',
      actions: ['dynamodb:PutItem'],
      resources: [props.table.tableArn],
    }));

    this.dlq = new sqs.Queue(this, 'Dlq', {
      queueName: 'edforge-usage-meter-dlq',
      retentionPeriod: cdk.Duration.days(14),
      enforceSSL: true,
    });

    new events.Rule(this, 'Rule', {
      eventBus: events.EventBus.fromEventBusName(this, 'Bus', props.eventBusName),
      eventPattern: { source: [ACTIVE_STUDENTS_SOURCE], detailType: [ACTIVE_STUDENTS_DETAIL_TYPE] },
      targets: [new targets.LambdaFunction(this.fn, { retryAttempts: 2, deadLetterQueue: this.dlq })],
    });
  }
}
