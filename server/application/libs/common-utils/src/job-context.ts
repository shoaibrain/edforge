import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Signed job context (Platform Core 5.B01, XM-05).
 *
 * A queued job used to carry the operator's JWT and act with it. The token
 * expires within an hour, and it lets the job do anything the operator could.
 * A job now carries who asked, for which tenant, what it may do, and when,
 * HMAC-signed with a key only the services hold (`JOB_CONTEXT_KEY`, a Secrets
 * Manager secret). The worker verifies the signature and the age, re-checks
 * the actor's access when it runs, and acts on a tenant-tagged session of its
 * own (`TenantClientCache.getForTenant`) instead of the operator's token.
 */
export interface JobContext {
  tenantId: string;
  actorUserId: string;
  /** What the job may do, e.g. `guardian:provision`. */
  scopes: string[];
  issuedAt: string;
}

export interface SignedJobContext extends JobContext {
  signature: string;
}

export const JOB_CONTEXT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export class JobContextError extends Error {
  constructor(readonly reason: 'malformed' | 'no-key' | 'tampered' | 'expired' | 'scope') {
    super(`job context refused: ${reason}`);
    this.name = 'JobContextError';
  }
}

function canonical(ctx: JobContext): string {
  return [ctx.tenantId, ctx.actorUserId, [...ctx.scopes].sort().join(','), ctx.issuedAt].join('\n');
}

function mac(ctx: JobContext, key: string): string {
  return createHmac('sha256', key).update(canonical(ctx)).digest('hex');
}

export function signJobContext(ctx: Omit<JobContext, 'issuedAt'> & { issuedAt?: string }, key: string | undefined, now: Date = new Date()): SignedJobContext {
  if (!key) throw new JobContextError('no-key');
  const full: JobContext = { tenantId: ctx.tenantId, actorUserId: ctx.actorUserId, scopes: [...ctx.scopes], issuedAt: ctx.issuedAt ?? now.toISOString() };
  return { ...full, signature: mac(full, key) };
}

/**
 * The verified context, or `JobContextError`: malformed, no key configured,
 * a signature that does not match (any field changed), older than `maxAgeMs`
 * or dated in the future, or missing the scope the job needs.
 */
export function verifyJobContext(
  signed: unknown,
  key: string | undefined,
  opts: { scope?: string; now?: Date; maxAgeMs?: number } = {},
): JobContext {
  if (!key) throw new JobContextError('no-key');
  const s = signed as Partial<SignedJobContext> | null;
  if (!s || typeof s.tenantId !== 'string' || !s.tenantId || typeof s.actorUserId !== 'string' || !s.actorUserId
    || !Array.isArray(s.scopes) || !s.scopes.every((x) => typeof x === 'string')
    || typeof s.issuedAt !== 'string' || typeof s.signature !== 'string') {
    throw new JobContextError('malformed');
  }
  const ctx: JobContext = { tenantId: s.tenantId, actorUserId: s.actorUserId, scopes: s.scopes, issuedAt: s.issuedAt };
  const expected = Buffer.from(mac(ctx, key), 'hex');
  const given = Buffer.from(s.signature, 'hex');
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw new JobContextError('tampered');
  const age = (opts.now ?? new Date()).getTime() - Date.parse(ctx.issuedAt);
  if (!Number.isFinite(age) || age < -60_000 || age > (opts.maxAgeMs ?? JOB_CONTEXT_MAX_AGE_MS)) throw new JobContextError('expired');
  if (opts.scope && !ctx.scopes.includes(opts.scope)) throw new JobContextError('scope');
  return ctx;
}

/**
 * CORE-5.B14 — the same key signs an event detail one service publishes for
 * another, so a consumer acts only on details a service with the key wrote.
 * The MAC covers every top-level field except `signature`, in key order.
 */
function canonicalDetail(detail: Record<string, unknown>): string {
  return JSON.stringify(Object.keys(detail).filter((k) => k !== 'signature').sort().map((k) => [k, detail[k]]));
}

export function signDetail<D extends Record<string, unknown>>(detail: D, key: string | undefined): D & { signature: string } {
  if (!key) throw new JobContextError('no-key');
  return { ...detail, signature: createHmac('sha256', key).update(canonicalDetail(detail)).digest('hex') };
}

export function detailSignatureValid(detail: Record<string, unknown>, key: string | undefined): boolean {
  if (!key || typeof detail.signature !== 'string') return false;
  const expected = Buffer.from(createHmac('sha256', key).update(canonicalDetail(detail)).digest('hex'), 'hex');
  const given = Buffer.from(detail.signature, 'hex');
  return expected.length === given.length && timingSafeEqual(expected, given);
}
