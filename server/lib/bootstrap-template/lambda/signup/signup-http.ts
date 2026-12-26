import { SignupError } from './signup-core';

export interface HttpResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

const STATUS: Record<SignupError['code'], number> = {
  INVALID: 400,
  CAPTCHA: 400,
  RATE_LIMITED: 429,
  INVALID_TOKEN: 400,
  EXPIRED: 410,
  SCHOOL_TAKEN: 409,
  AT_CAPACITY: 503,
  NOT_FOUND: 404,
};

export function json(statusCode: number, body: unknown): HttpResult {
  return { statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: JSON.stringify(body) };
}

export function parseBody(event: { body?: string | null; isBase64Encoded?: boolean }): Record<string, unknown> {
  if (!event.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  if (raw.length > 4096) throw new SignupError('INVALID', 'Request too large');
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    throw new SignupError('INVALID', 'Request body must be JSON');
  }
}

/** Expected failures answer with their own status and message; anything else is a 500 with no detail. */
export function failure(e: unknown, log: (m: string) => void = console.error): HttpResult {
  if (e instanceof SignupError) return json(STATUS[e.code], { error: e.code, message: e.message, ...(e.retryAfterSeconds ? { retryAfterSeconds: e.retryAfterSeconds } : {}) });
  log(`sign-up request failed: ${(e as Error)?.name ?? 'Error'}`);
  return json(500, { error: 'INTERNAL', message: 'Something went wrong, try again later' });
}
