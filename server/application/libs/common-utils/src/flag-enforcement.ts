/**
 * The warn → enforce step of a flagged tightening (Platform Core plan §0.4).
 *
 * A guard computes whether the caller would be refused, then calls
 * `flaggedRefusal(mode, …)`: in `warn` and `enforce` it writes one EMF metric
 * line (namespace `EdForge/Core`, no extra IAM), and it returns true — refuse —
 * only in `enforce`. In `off` the guard should not compute the decision at all.
 */
export const CORE_METRIC_NAMESPACE = 'EdForge/Core';

export function coreMetricLine(metric: string, dimensions: Record<string, string>, at = Date.now()): string {
  const keys = Object.keys(dimensions);
  return JSON.stringify({
    _aws: {
      Timestamp: at,
      CloudWatchMetrics: [
        {
          Namespace: CORE_METRIC_NAMESPACE,
          Dimensions: keys.length ? [keys] : [[]],
          Metrics: [{ Name: metric, Unit: 'Count' }],
        },
      ],
    },
    ...dimensions,
    [metric]: 1,
  });
}

export function recordCoreMetric(
  metric: string,
  dimensions: Record<string, string>,
  writeLine: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): void {
  try {
    writeLine(coreMetricLine(metric, dimensions));
  } catch {
    // A metric must never fail the request.
  }
}

/** Records the would-be refusal and says whether to refuse it (only in `enforce`). */
export function flaggedRefusal(
  mode: string,
  metric: string,
  dimensions: Record<string, string>,
  writeLine?: (line: string) => void,
): boolean {
  if (mode !== 'warn' && mode !== 'enforce') return false;
  recordCoreMetric(metric, { ...dimensions, Mode: mode }, writeLine);
  return mode === 'enforce';
}
