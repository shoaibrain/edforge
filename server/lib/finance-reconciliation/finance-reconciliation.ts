import * as crypto from 'crypto';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import type * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';
import { attachSchedule } from '../cdk-patterns/scheduled-target';
import { serviceFunctionName } from '../utilities/function-names';
import { METRIC_NAMESPACE, TRUNCATED_METRIC, VIOLATIONS_METRIC } from './metrics';

/** Daily, 02:15 Asia/Kathmandu: after recurring billing (01:30), before the school day. */
export const RECONCILIATION_SCHEDULE = 'cron(15 2 * * ? *)';

export interface FinanceReconciliationProps {
  readonly tier: string;
  readonly tableName: string;
  readonly tableArn: string;
  /**
   * One schedule per tenant (CDK_PARAM_FINANCE_RECONCILIATION_TENANTS, comma-separated,
   * from the operator's .env). The function reads the finance table only, so it
   * does not enumerate tenants from identity.
   */
  readonly tenantIds: readonly string[];
  /** CDK_PARAM_FINANCE_RECONCILIATION_SCHEDULE=true. Off by default: the schedules synthesize DISABLED. */
  readonly scheduleEnabled: boolean;
  /** Stop reading a tenant after this many items and report it truncated. */
  readonly maxItems?: number;
  /**
   * FIN-9.4 — CDK_PARAM_FINANCE_RECONCILIATION_ALARM=true (one alarm slot). Off by default: the account's
   * alarm budget is full, so the alarm exists only after the owner frees a slot.
   */
  readonly alarmEnabled?: boolean;
  /** The ops topic (CDK_PARAM_OPERATOR_TOPIC_ARN) the alarm notifies, when set. */
  readonly operatorTopicArn?: string;
}

/**
 * The composite-ready signal: the day's total violations across every check
 * and tenant, plus the truncated runs. 0 means every scheduled run read its
 * whole tenant and found nothing; anything above 0 needs a look. The
 * dimensionless series are the ones the handler publishes beside the per-check ones.
 */
export function reconciliationNotCleanSignal(period: cdk.Duration = cdk.Duration.days(1)): cloudwatch.MathExpression {
  const metric = (metricName: string) => new cloudwatch.Metric({ namespace: METRIC_NAMESPACE, metricName, statistic: 'Sum', period });
  return new cloudwatch.MathExpression({
    expression: 'FILL(violations, 0) + FILL(truncated, 0)',
    usingMetrics: { violations: metric(VIOLATIONS_METRIC), truncated: metric(TRUNCATED_METRIC) },
    period,
    label: 'finance reconciliation violations + truncated runs',
  });
}

/**
 * FIN-9.3 — the read-only scheduled reconciliation.
 *
 * The role is created first and on its own, with its one permission inline
 * (CLAUDE.md, "Pre-create IAM roles"): dynamodb:Query on the finance table.
 * No index, no Scan, no write, no other table.
 */
export class FinanceReconciliation extends Construct {
  public readonly role: iam.Role;
  public readonly fn: lambdaNodejs.NodejsFunction;
  public readonly schedules: scheduler.CfnSchedule[] = [];
  public readonly alarm?: cloudwatch.Alarm;

  constructor(scope: Construct, id: string, props: FinanceReconciliationProps) {
    super(scope, id);

    this.role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole')],
      inlinePolicies: {
        FinanceTableReadOnly: new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({ actions: ['dynamodb:Query'], resources: [props.tableArn] })],
        }),
      },
      description: `Read-only finance reconciliation (${props.tier}): Query on the finance table`,
    });

    this.fn = new lambdaNodejs.NodejsFunction(this, 'Function', {
      functionName: serviceFunctionName('finance', props.tier, 'reconciliation'),
      entry: path.join(__dirname, 'lambda/handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.X86_64,
      // Measured at the 100k-item budget (invoices with 4 lines, ledger rows):
      // rows ~100 MB, after reconcile() ~115 MB, RSS ~220 MB. 1024 MB leaves >4x headroom.
      memorySize: 1024,
      timeout: cdk.Duration.minutes(10),
      role: this.role,
      environment: {
        FINANCE_TABLE_NAME: props.tableName,
        RECONCILIATION_MAX_ITEMS: String(props.maxItems ?? 100_000),
      },
      logRetention: logs.RetentionDays.SEVEN_YEARS,
      description: `Daily read-only finance reconciliation per tenant (FIN-9.3), ${props.tier} tier`,
      bundling: { minify: true, sourceMap: false, target: 'node22' },
    });

    for (const tenantId of props.tenantIds) {
      // Keyed by a digest, so reordering the list moves no schedule and the id carries no tenant id.
      const host = new Construct(this, `Tenant${crypto.createHash('sha256').update(tenantId).digest('hex').slice(0, 12)}`);
      this.schedules.push(
        attachSchedule(host, this.fn, {
          schedule: RECONCILIATION_SCHEDULE,
          timezone: 'Asia/Kathmandu',
          description: 'Daily read-only finance reconciliation for one tenant (FIN-9.3)',
          enabled: props.scheduleEnabled,
          input: { tenantId },
        }),
      );
    }

    if (props.alarmEnabled) {
      this.alarm = new cloudwatch.Alarm(this, 'NotCleanAlarm', {
        alarmName: `edforge-finance-reconciliation-${props.tier.toLowerCase()}`,
        alarmDescription:
          'The daily finance reconciliation found violations, or could not read a whole tenant (truncated). ' +
          'Logs: /aws/lambda/' + serviceFunctionName('finance', props.tier, 'reconciliation') +
          ' (action finance.reconciliation.violation). Runbook: docs/operations/finance-post-deploy-monitor.md.',
        metric: reconciliationNotCleanSignal(),
        threshold: 0,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      if (props.operatorTopicArn) {
        this.alarm.addAlarmAction(new cwActions.SnsAction(sns.Topic.fromTopicArn(this, 'OperatorTopic', props.operatorTopicArn)));
      }
    }
  }
}

/** CDK_PARAM_FINANCE_RECONCILIATION_TENANTS → tenant ids; blanks and duplicates dropped. */
export function parseTenantList(raw: string | undefined): string[] {
  return [...new Set((raw ?? '').split(',').map((s) => s.trim()).filter(Boolean))];
}
