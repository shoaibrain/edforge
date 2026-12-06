import { Logger } from '@nestjs/common';

const logger = new Logger('PendingWork');

/**
 * Default upper bound for draining in-flight background emissions before a
 * Lambda handler resolves (#459). Warm EventBridge PutEvents calls finish in
 * 20-50ms; 2000ms gives plenty of headroom while guaranteeing a degraded AWS
 * endpoint cannot hang an HTTP response.
 */
export const DEFAULT_PENDING_WORK_FLUSH_TIMEOUT_MS = 2_000;

const pending = new Set<Promise<void>>();

function resolvedDefaultTimeoutMs(): number {
  const raw = process.env.PENDING_WORK_FLUSH_TIMEOUT_MS;
  if (!raw) return DEFAULT_PENDING_WORK_FLUSH_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_PENDING_WORK_FLUSH_TIMEOUT_MS;
}

/**
 * Register a fire-and-forget async side effect (EventBridge PutEvents,
 * analytics emission, best-effort audit write) so the Lambda entrypoint can
 * drain it before the execution environment freezes (#459).
 *
 * Returns the original promise unchanged; rejections are swallowed on the
 * internal tracking handle so tracking never introduces unhandled rejections.
 */
export function trackPendingWork<T>(promise: Promise<T>): Promise<T> {
  const tracked: Promise<void> = Promise.resolve(promise)
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      pending.delete(tracked);
    });
  pending.add(tracked);
  return promise;
}

/** Current count of in-flight tracked promises (diagnostics and tests). */
export function pendingWorkCount(): number {
  return pending.size;
}

/**
 * Drain all tracked pending work up to `timeoutMs` before returning.
 * Loops to catch chained follow-up emissions scheduled while earlier ones
 * settle. Never throws and always clears its timeout handle.
 */
export async function flushPendingWork(
  timeoutMs: number = resolvedDefaultTimeoutMs(),
): Promise<{ drained: number; timedOut: number }> {
  if (pending.size === 0) {
    return { drained: 0, timedOut: 0 };
  }

  const deadline = Date.now() + Math.max(0, timeoutMs);
  let drained = 0;

  while (pending.size > 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;

    const batch = [...pending];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settledInTime = false;

    try {
      await Promise.race([
        Promise.allSettled(batch).then(() => {
          settledInTime = true;
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remaining);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    if (settledInTime) {
      drained += batch.length;
    } else {
      break;
    }
  }

  const timedOut = pending.size;
  if (timedOut > 0) {
    logger.warn(
      `flushPendingWork timed out after ${timeoutMs}ms with ${timedOut} emission(s) still in flight`,
    );
  }
  return { drained, timedOut };
}
