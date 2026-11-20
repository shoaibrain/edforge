import { ConflictException } from '@nestjs/common';
import { flag } from './runtime-flags';

/**
 * CORE-13.B02 (DATA-08) — optimistic concurrency on people rows. A write is
 * conditioned on the row still carrying the version that was read, so a
 * concurrent edit fails with 409 instead of being overwritten. The caller's
 * ExpressionAttributeNames must map `#version` to `version`.
 */
export interface VersionGuard {
  condition: string;
  values: Record<string, unknown>;
}

export const VERSION_CONFLICT = 'VERSION_CONFLICT';

export function versionGuard(read: { version?: number } | null | undefined): VersionGuard {
  return typeof read?.version === 'number'
    ? { condition: '#version = :expectedVersion', values: { ':expectedVersion': read.version } }
    : { condition: 'attribute_not_exists(#version)', values: {} };
}

/** The guard when the service's `versionCheck` flag is `on`; otherwise none, and the write stays unconditioned. */
export async function versionGuardIfOn(service: string, read: { version?: number } | null | undefined): Promise<VersionGuard | undefined> {
  return (await flag(service, 'versionCheck')) === 'on' ? versionGuard(read) : undefined;
}

/** An existing condition joined with the guard's. */
export function withGuard(condition: string | undefined, guard: VersionGuard | undefined): string | undefined {
  if (!guard) return condition;
  return condition ? `(${condition}) AND ${guard.condition}` : guard.condition;
}

/**
 * A failed condition on a guarded write is a concurrent edit (409); any other
 * error is rethrown as is. For a transaction, `transactIndex` is the guarded
 * item's position.
 */
export function versionConflictOr(err: unknown, guard: VersionGuard | undefined, transactIndex?: number): never {
  const e = err as { name?: string; CancellationReasons?: Array<{ Code?: string }> } | null;
  const failed = e?.name === 'ConditionalCheckFailedException'
    || (transactIndex !== undefined && e?.name === 'TransactionCanceledException' && e.CancellationReasons?.[transactIndex]?.Code === 'ConditionalCheckFailed');
  if (guard && failed) {
    throw new ConflictException({ code: VERSION_CONFLICT, message: 'This record changed after it was read; reload and try again' });
  }
  throw err;
}
