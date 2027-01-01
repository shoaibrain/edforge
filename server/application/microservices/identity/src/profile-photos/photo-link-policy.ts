import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { Staff } from '../common/entities/staff.entity';
import type { User } from '../common/entities/user.entity';

export type PhotoFieldsRecord = {
  photoKey?: string;
  photoVersion?: string;
  version?: number;
};

export interface ConditionClause {
  ConditionExpression: string;
  ExpressionAttributeNames: Record<string, string>;
  ExpressionAttributeValues: Record<string, unknown>;
}

/**
 * Only active, non-archived staff records may automatically inherit a linked
 * user's personal profile photo (#2842 review finding #4).
 */
export function isEligibleStaffForPhotoMirror(
  staff: Pick<Staff, 'employmentStatus' | 'archivedAt'>,
): boolean {
  return staff.employmentStatus === 'active' && !staff.archivedAt;
}

/**
 * Shared reconciliation rule for `StaffAccountService.link()` and
 * `StaffService.createStaff()` (#2842 review finding #5):
 * - Copies only when one side holds a complete `(photoKey, photoVersion)` and
 *   the other side holds neither (`!photoKey && !photoVersion`).
 * - Never publishes `USER` → `STAFF` onto ended/archived staff.
 * - Leaves identical, partial, or divergent pairs untouched (`target: 'none'`).
 */
export function reconcilePhotoForLink(
  staff: Pick<Staff, 'employmentStatus' | 'archivedAt' | 'photoKey' | 'photoVersion'>,
  user: Pick<User, 'photoKey' | 'photoVersion'>,
):
  | { target: 'none' }
  | { target: 'staff' | 'user'; photoKey: string; photoVersion: string } {
  const userComplete = Boolean(user.photoKey && user.photoVersion);
  const userEmpty = !user.photoKey && !user.photoVersion;
  const staffComplete = Boolean(staff.photoKey && staff.photoVersion);
  const staffEmpty = !staff.photoKey && !staff.photoVersion;

  if (userComplete && staffEmpty && isEligibleStaffForPhotoMirror(staff)) {
    return { target: 'staff', photoKey: user.photoKey!, photoVersion: user.photoVersion! };
  }
  if (staffComplete && userEmpty) {
    return { target: 'user', photoKey: staff.photoKey!, photoVersion: staff.photoVersion! };
  }
  return { target: 'none' };
}

/**
 * Optimistic-concurrency fence on numeric `version` (or absence on legacy rows).
 * Every photo/link write must also increment `#version = if_not_exists(#version, :zero) + :one`
 * so concurrent `login-reissue` or competing photo writes detect the change.
 */
export function versionCondition(version: number | undefined, suffix: string): ConditionClause {
  const nameKey = `#ver_${suffix}`;
  const valKey = `:ver_${suffix}`;
  if (typeof version === 'number') {
    return {
      ConditionExpression: `${nameKey} = ${valKey}`,
      ExpressionAttributeNames: { [nameKey]: 'version' },
      ExpressionAttributeValues: { [valKey]: version },
    };
  }
  return {
    ConditionExpression: `attribute_not_exists(${nameKey})`,
    ExpressionAttributeNames: { [nameKey]: 'version' },
    ExpressionAttributeValues: {},
  };
}

/**
 * Exact snapshot fence on `(photoKey, photoVersion)` (including absence).
 */
export function photoSnapshotCondition(
  record: Pick<PhotoFieldsRecord, 'photoKey' | 'photoVersion'>,
  suffix: string,
): ConditionClause {
  const parts: string[] = [];
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};

  const pkName = `#pk_${suffix}`;
  const pvName = `#pv_${suffix}`;
  names[pkName] = 'photoKey';
  names[pvName] = 'photoVersion';

  if (record.photoKey !== undefined) {
    const pkVal = `:pk_${suffix}`;
    parts.push(`${pkName} = ${pkVal}`);
    values[pkVal] = record.photoKey;
  } else {
    parts.push(`attribute_not_exists(${pkName})`);
  }

  if (record.photoVersion !== undefined) {
    const pvVal = `:pv_${suffix}`;
    parts.push(`${pvName} = ${pvVal}`);
    values[pvVal] = record.photoVersion;
  } else {
    parts.push(`attribute_not_exists(${pvName})`);
  }

  return {
    ConditionExpression: parts.join(' AND '),
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  };
}

const TRANSIENT_DDB_NAMES = new Set([
  'ProvisionedThroughputExceededException',
  'ThrottlingException',
  'TransactionInProgressException',
  'RequestLimitExceeded',
]);

const TRANSIENT_CANCEL_REASONS = new Set([
  'ProvisionedThroughputExceeded',
  'ThrottlingError',
  'TransactionConflict',
]);

export function isTransientDynamoError(err: unknown): boolean {
  const e = err as {
    name?: string;
    CancellationReasons?: Array<{ Code?: string }>;
  };
  if (e?.name && TRANSIENT_DDB_NAMES.has(e.name)) return true;
  if (e?.name === 'TransactionCanceledException' && Array.isArray(e.CancellationReasons)) {
    const nonNone = e.CancellationReasons.map((r) => r.Code).filter((c) => c && c !== 'None');
    return nonNone.length > 0 && nonNone.every((c) => TRANSIENT_CANCEL_REASONS.has(c!));
  }
  return false;
}

export function isConditionConflictError(err: unknown): boolean {
  const e = err as {
    name?: string;
    CancellationReasons?: Array<{ Code?: string }>;
  };
  if (e?.name === 'ConditionalCheckFailedException') return true;
  if (e?.name === 'TransactionCanceledException') {
    if (!Array.isArray(e.CancellationReasons)) return true;
    return e.CancellationReasons.some((r) => r.Code === 'ConditionalCheckFailed');
  }
  return false;
}

export async function withTransientRetry<T>(
  op: () => Promise<T>,
  maxRetries = 2,
  baseDelayMs = 40,
): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await op();
    } catch (err) {
      if (!isTransientDynamoError(err) || attempt >= maxRetries) throw err;
      const delayMs = baseDelayMs * (attempt + 1);
      attempt++;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export function throwMappedDdbWriteError(
  err: unknown,
  conflictCode: string,
  conflictMessage: string,
): never {
  if (isConditionConflictError(err)) {
    throw new ConflictException({ code: conflictCode, message: conflictMessage });
  }
  if (isTransientDynamoError(err)) {
    throw new ServiceUnavailableException({
      code: 'DYNAMODB_THROTTLED',
      message: 'The service is temporarily busy; retry your request',
    });
  }
  throw err;
}
