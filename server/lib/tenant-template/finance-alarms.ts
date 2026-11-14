import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';

/** The finance service's EMF names (finance-exception.filter.ts); CDK cannot import the service. */
export const FINANCE_NAMESPACE = 'EdForge/Finance';
export const FINANCE_SERVER_ERROR_METRIC = 'FinanceServerError';
export const FINANCE_DOMAIN_ERROR_METRIC = 'FinanceDomainError';

/** Refusals in 5 minutes above which the domain-error rate is a spike. Owner-tunable; no baseline exists yet. */
export const DOMAIN_ERROR_SPIKE_PER_5_MIN = 25;

/**
 * FIN-9.10 — the composite-ready error-rate signal: 1 in a 5-minute period
 * with any finance 5xx, or with more domain refusals than the spike line,
 * else 0. Both series are the dimensionless companions the filter publishes.
 */
export function financeErrorRateSignal(spike: number = DOMAIN_ERROR_SPIKE_PER_5_MIN): cloudwatch.MathExpression {
  const period = cdk.Duration.minutes(5);
  const metric = (metricName: string) => new cloudwatch.Metric({ namespace: FINANCE_NAMESPACE, metricName, statistic: 'Sum', period });
  return new cloudwatch.MathExpression({
    expression: `IF(FILL(server, 0) > 0 OR FILL(domain, 0) > ${spike}, 1, 0)`,
    usingMetrics: { server: metric(FINANCE_SERVER_ERROR_METRIC), domain: metric(FINANCE_DOMAIN_ERROR_METRIC) },
    period,
    label: 'finance 5xx, or a domain-error spike',
  });
}

export interface FinanceErrorRateAlarmProps {
  readonly tier: string;
  readonly operatorTopicArn?: string;
  readonly spike?: number;
}

/** Created only with CDK_PARAM_FINANCE_ERROR_RATE_ALARM=true: the account's alarm budget is full (one slot). */
export class FinanceErrorRateAlarm extends Construct {
  public readonly alarm: cloudwatch.Alarm;

  constructor(scope: Construct, id: string, props: FinanceErrorRateAlarmProps) {
    super(scope, id);
    this.alarm = new cloudwatch.Alarm(this, 'Alarm', {
      alarmName: `edforge-finance-error-rate-${props.tier.toLowerCase()}`,
      alarmDescription:
        `A finance response was a 5xx, or more than ${props.spike ?? DOMAIN_ERROR_SPIKE_PER_5_MIN} requests were refused with a ` +
        'finance code, in the last 5 minutes. Runbook: docs/operations/finance-post-deploy-monitor.md.',
      metric: financeErrorRateSignal(props.spike),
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
