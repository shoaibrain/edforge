import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';

/** The EMF names the services emit (common-utils iam-metrics.ts, outbox.ts; the deprovisioner); CDK cannot import them. */
export const CORE_NAMESPACE = 'EdForge/Core';
export const IAM_FAILURE_ROLLUP_METRIC = 'IamFailure';
export const FOREIGN_USER_SKIPPED_METRIC = 'LifecycleForeignUserSkipped';
export const OUTBOX_OVERDUE_METRIC = 'OutboxOverdueSeconds';
export const RECONCILE_INCREASE_METRIC = 'ReconcileIncreasedChecks';
export const IAM_FAILURE_SERVICES = ['identity', 'academics'] as const;

/** The outbox sweep runs every 5 minutes: an item 15 minutes overdue means three sweeps did not pick it up. */
export const OUTBOX_OVERDUE_ALARM_SECONDS = 900;

/**
 * CORE-10.B04 — 1 in a 5-minute period with any IAM failure (every
 * `recordIamFailure` metric, through the per-service `IamFailure` rollup), a
 * deprovisioning that skipped another tenant's user, a nightly reconciliation
 * whose drift grew (CORE-10.B05), or an outbox item more than 15 minutes
 * overdue in either service; else 0.
 */
export function coreIamSignal(): cloudwatch.MathExpression {
  const period = cdk.Duration.minutes(5);
  const metric = (metricName: string, statistic: string, service?: string) =>
    new cloudwatch.Metric({ namespace: CORE_NAMESPACE, metricName, statistic, period, ...(service && { dimensionsMap: { Service: service } }) });
  return new cloudwatch.MathExpression({
    expression:
      `IF(FILL(identityFailures, 0) + FILL(academicsFailures, 0) + FILL(foreignUsers, 0) + FILL(reconcileIncrease, 0) > 0` +
      ` OR FILL(identityOverdue, 0) > ${OUTBOX_OVERDUE_ALARM_SECONDS} OR FILL(academicsOverdue, 0) > ${OUTBOX_OVERDUE_ALARM_SECONDS}, 1, 0)`,
    usingMetrics: {
      identityFailures: metric(IAM_FAILURE_ROLLUP_METRIC, 'Sum', 'identity'),
      academicsFailures: metric(IAM_FAILURE_ROLLUP_METRIC, 'Sum', 'academics'),
      foreignUsers: metric(FOREIGN_USER_SKIPPED_METRIC, 'Sum'),
      reconcileIncrease: metric(RECONCILE_INCREASE_METRIC, 'Sum'),
      identityOverdue: metric(OUTBOX_OVERDUE_METRIC, 'Maximum', 'identity'),
      academicsOverdue: metric(OUTBOX_OVERDUE_METRIC, 'Maximum', 'academics'),
    },
    period,
    label: 'an IAM failure, a foreign user skipped, reconciliation drift that grew, or an overdue outbox',
  });
}

export interface CoreIamAlarmProps {
  readonly tier: string;
  readonly operatorTopicArn?: string;
}

/** Created only with CDK_PARAM_CORE_IAM_ALARM=true: one alarm slot, and the account's alarm budget is full. */
export class CoreIamAlarm extends Construct {
  public readonly alarm: cloudwatch.Alarm;

  constructor(scope: Construct, id: string, props: CoreIamAlarmProps) {
    super(scope, id);
    this.alarm = new cloudwatch.Alarm(this, 'Alarm', {
      alarmName: `edforge-core-iam-${props.tier.toLowerCase()}`,
      alarmDescription:
        'Platform Core: an IAM failure (guardian provisioning or link, a staff lifecycle effect, a dead-lettered outbox item, ' +
        'a school-binding violation, a refused delegation or role read), a deprovisioning that skipped another tenant\'s user, ' +
        'a nightly reconciliation (edforge-core-reconcile) whose drift count rose, ' +
        `or an outbox item more than ${OUTBOX_OVERDUE_ALARM_SECONDS / 60} minutes overdue, in the last 5 minutes. ` +
        'Find which in Logs Insights: filter Service and the metric field (e.g. DelegationDenied) on the identity and academics function logs.',
      metric: coreIamSignal(),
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
