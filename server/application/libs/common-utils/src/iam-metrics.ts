import { CORE_METRIC_NAMESPACE } from './flag-enforcement';

/**
 * CORE-10.B03 — IAM failure metrics. Each is a Count in `EdForge/Core` with
 * the single dimension `Service`, so an alarm (CORE-10.B04) can watch one
 * time series per metric and service. The detail (a code, a reason, the
 * outbox kind) rides along as plain fields for Logs Insights, not as
 * dimensions.
 *
 * Every line also counts `IamFailure`, the per-service rollup one alarm
 * watches (CORE-10.B04): the account's alarm budget has no room for an alarm
 * per metric.
 */
export const IAM_FAILURE_METRICS = [
  'GuardianProvisionFailed',
  'GuardianProvisionRefused',
  'GuardianLinkFailed',
  'LifecycleEffectFailed',
  'OutboxDeadLettered',
  'SchoolBindingViolation',
  'DelegationDenied',
  'RoleReadOutOfScope',
] as const;
export type IamFailureMetric = (typeof IAM_FAILURE_METRICS)[number];
export const IAM_FAILURE_ROLLUP = 'IamFailure';

export function iamFailureLine(metric: IamFailureMetric, service: string, detail: Record<string, string> = {}, at = Date.now()): string {
  return JSON.stringify({
    _aws: {
      Timestamp: at,
      CloudWatchMetrics: [{
        Namespace: CORE_METRIC_NAMESPACE,
        Dimensions: [['Service']],
        Metrics: [{ Name: metric, Unit: 'Count' }, { Name: IAM_FAILURE_ROLLUP, Unit: 'Count' }],
      }],
    },
    ...detail,
    Service: service,
    [metric]: 1,
    [IAM_FAILURE_ROLLUP]: 1,
  });
}

export function recordIamFailure(
  metric: IamFailureMetric,
  service: string,
  detail: Record<string, string> = {},
  writeLine: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): void {
  try {
    writeLine(iamFailureLine(metric, service, detail));
  } catch {
    // A metric must never fail the request.
  }
}
