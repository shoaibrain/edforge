/**
 * Count each scope resolved by email instead of by the caller's user id
 * (FIN-H.4), so production shows how many records still lack an id link.
 * CloudWatch embedded metric format: one log line, no extra IAM.
 */
export const ACADEMICS_METRIC_NAMESPACE = 'EdForge/Academics';
export const SCOPE_EMAIL_FALLBACK_METRIC = 'ScopeEmailFallback';

export type ScopeFallbackKind = 'teacher' | 'student';
/** `used`: a scope came from the email match. `refused_unverified`: it would have, but the email is unverified. */
export type ScopeFallbackOutcome = 'used' | 'refused_unverified';

export function scopeEmailFallbackEmf(kind: ScopeFallbackKind, at = Date.now(), outcome: ScopeFallbackOutcome = 'used'): string {
  return JSON.stringify({
    _aws: {
      Timestamp: at,
      CloudWatchMetrics: [
        {
          Namespace: ACADEMICS_METRIC_NAMESPACE,
          Dimensions: [['Kind'], ['Kind', 'Outcome']],
          Metrics: [{ Name: SCOPE_EMAIL_FALLBACK_METRIC, Unit: 'Count' }],
        },
      ],
    },
    Kind: kind,
    Outcome: outcome,
    [SCOPE_EMAIL_FALLBACK_METRIC]: 1,
  });
}

export function recordScopeEmailFallback(
  kind: ScopeFallbackKind,
  outcome: ScopeFallbackOutcome = 'used',
  writeLine: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): void {
  try {
    writeLine(scopeEmailFallbackEmf(kind, Date.now(), outcome));
  } catch {
    // A metric must never fail the request.
  }
}
