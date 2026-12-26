import { HttpException, ServiceUnavailableException } from '@nestjs/common';

/** True when identity could not be asked, which is not a "no": the answer is never cached and reads as "try again". */
export function lookupUnavailable(result: { allowed: boolean; reason?: string } | undefined): boolean {
  return !!result && !result.allowed && !!result.reason?.startsWith('Permission check unavailable');
}

export function permissionCheckUnavailable(): ServiceUnavailableException {
  return new ServiceUnavailableException({ code: 'IDENTITY_UNAVAILABLE', errorCode: 'IDENTITY_UNAVAILABLE', message: 'Your access could not be checked; try again' });
}

/** `checkPermission(...)` for a caller that refuses the request on a "no": an unanswered one throws "try again" instead. */
export function asked<T extends { allowed: boolean; reason?: string } | undefined>(result: T): T {
  if (lookupUnavailable(result)) throw permissionCheckUnavailable();
  return result;
}

/** A thrown lookup that never got an answer (no status, 429 or 5xx), as opposed to a refusal. */
export function lookupFailed(error: unknown): boolean {
  const status = error instanceof HttpException ? error.getStatus() : (error as { response?: { status?: number } })?.response?.status;
  return !status || status === 429 || status >= 500;
}
