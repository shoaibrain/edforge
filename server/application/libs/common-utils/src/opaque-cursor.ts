import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { BadRequestException, CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { map, type Observable } from 'rxjs';
import { recordCoreMetric } from './flag-enforcement';

/**
 * CORE-13.B09 (SEC-18) — pagination cursors leave the API opaque. Inside, a
 * cursor is base64 JSON of a DynamoDB key, which names the tenant and the
 * key layout. At the edge it is sealed with authenticated encryption
 * (AES-256-GCM: confidential and tamper-evident, the integrity an HMAC would
 * give) bound to the caller's tenant, so it carries no readable tenant or
 * key, a changed cursor is a 400, and another tenant's cursor does not open.
 */
const PREFIX = 'c1.';
/** Query parameters that carry a cursor in. */
export const CURSOR_PARAMS = ['cursor', 'lastEvaluatedKey'] as const;
/** Response fields that carry a cursor out. */
export const CURSOR_FIELDS = ['lastEvaluatedKey', 'nextCursor'] as const;

const keyFrom = (secret: string) => createHash('sha256').update(`edforge-cursor-v1|${secret}`).digest();

export function invalidCursorError(): BadRequestException {
  return new BadRequestException({ code: 'INVALID_CURSOR', message: 'The pagination cursor is not valid; start again from the first page' });
}

export const isSealedCursor = (cursor: string): boolean => cursor.startsWith(PREFIX);

export function sealCursor(raw: string, tenantId: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFrom(secret), iv);
  cipher.setAAD(Buffer.from(tenantId));
  const body = Buffer.concat([cipher.update(raw, 'utf8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/** The internal cursor a sealed one carries; a changed, truncated or other tenant's cursor is a 400. */
export function openCursor(sealed: string, tenantId: string, secret: string): string {
  if (!isSealedCursor(sealed)) throw invalidCursorError();
  try {
    const bytes = Buffer.from(sealed.slice(PREFIX.length), 'base64url');
    if (bytes.length < 29) throw new Error('short');
    const decipher = createDecipheriv('aes-256-gcm', keyFrom(secret), bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(tenantId));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    throw invalidCursorError();
  }
}

export interface CursorPolicy {
  secret: string | undefined;
  /** CORE-13.B09: raw cursors are still accepted for one release (13.B10 turns this off). */
  acceptRaw: boolean;
}

/** An incoming cursor as the service reads it: opened when sealed, passed through when raw and still accepted. */
export function inboundCursor(value: string, tenantId: string, policy: CursorPolicy): string {
  if (!policy.secret) return value;
  if (isSealedCursor(value)) return openCursor(value, tenantId, policy.secret);
  if (!policy.acceptRaw) throw invalidCursorError();
  recordCoreMetric('RawCursorAccepted', { Service: process.env.SERVICE_NAME ?? 'unknown' });
  return value;
}

/** A response body with its cursor fields sealed (top level, as every list response carries them). */
export function sealResponseCursors<T>(body: T, tenantId: string, secret: string | undefined): T {
  if (!secret || !body || typeof body !== 'object' || Array.isArray(body)) return body;
  const out = { ...(body as Record<string, unknown>) };
  for (const field of CURSOR_FIELDS) {
    const v = out[field];
    if (typeof v === 'string' && v && !isSealedCursor(v)) out[field] = sealCursor(v, tenantId, secret);
  }
  return out as T;
}

/**
 * The edge of every service: cursor query parameters are opened before the
 * handler reads them, and cursor fields in the response are sealed. A request
 * with no authenticated tenant (internal-key routes) is left as it is.
 */
@Injectable()
export class OpaqueCursorInterceptor implements NestInterceptor {
  /** The key comes from `CURSOR_KEY`; without it (local runs) cursors pass through as they are. */
  protected policy(): CursorPolicy {
    return { secret: process.env.CURSOR_KEY, acceptRaw: true };
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest<{ query?: Record<string, unknown>; user?: { tenantId?: string } }>();
    const tenantId = req.user?.tenantId;
    const policy = this.policy();
    if (!tenantId || !policy.secret) return next.handle();
    for (const param of CURSOR_PARAMS) {
      const v = req.query?.[param];
      if (typeof v === 'string' && v) req.query![param] = inboundCursor(v, tenantId, policy);
    }
    return next.handle().pipe(map((body) => sealResponseCursors(body, tenantId, policy.secret)));
  }
}
