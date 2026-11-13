/**
 * Count each scope resolved by email instead of by the caller's user id
 * (FIN-H.4), so production shows how many records still lack an id link.
 * CloudWatch embedded metric format: one log line, no extra IAM.
 */
export const ACADEMICS_METRIC_NAMESPACE = 'EdForge/Academics';
export const SCOPE_EMAIL_FALLBACK_METRIC = 'ScopeEmailFallback';

export type ScopeFallbackKind = 'teacher' | 'student';

export function scopeEmailFallbackEmf(kind: ScopeFallbackKind, at = Date.now()): string {
  return JSON.stringify({
    _aws: {
      Timestamp: at,
      CloudWatchMetrics: [
        {
          Namespace: ACADEMICS_METRIC_NAMESPACE,
          Dimensions: [['Kind']],
          Metrics: [{ Name: SCOPE_EMAIL_FALLBACK_METRIC, Unit: 'Count' }],
        },
      ],
    },
    Kind: kind,
    [SCOPE_EMAIL_FALLBACK_METRIC]: 1,
  });
}

export function recordScopeEmailFallback(
  kind: ScopeFallbackKind,
  writeLine: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): void {
  try {
    writeLine(scopeEmailFallbackEmf(kind));
  } catch {
    // A metric must never fail the request.
  }
}
