import { createHash } from 'crypto';
import { Logger, UnauthorizedException } from '@nestjs/common';
import { v5 as uuidv5 } from 'uuid';
import { stableUserId } from './stable-user-id';

const SESSION_ORIGIN_NAMESPACE = '6f1c2b5e-8d4a-4f3e-9b7a-2c1d0e9f8a7b';

/**
 * CORE-8.B08 (LC-15) — the session id of one authentication: derived from
 * the user and Cognito's origin_jti, so every token refreshed from that
 * sign-in maps to the same identity SESSION row.
 */
export function sessionIdForOrigin(userId: string, originJti: string): string {
  return uuidv5(`${userId}:${originJti}`, SESSION_ORIGIN_NAMESPACE);
}

/** What a revocation check needs from a bearer token (already verified upstream). */
export interface RevocationClaims {
  userId: string;
  tenantId: string;
  originJti?: string;
  /** When the person signed in, in epoch seconds; refreshed tokens keep it. */
  authTime?: number;
  tokenHash: string;
  bearer: string;
}

export function revocationClaims(bearer: string): RevocationClaims | null {
  try {
    const seg = bearer.split('.')[1];
    if (!seg) return null;
    const payload = JSON.parse(Buffer.from(seg, 'base64').toString('utf8'));
    const userId = payload ? stableUserId(payload) : undefined;
    if (!userId || !payload['custom:tenantId']) return null;
    const authTime = typeof payload.auth_time === 'number' ? payload.auth_time : payload.iat;
    return {
      ...(typeof authTime === 'number' && { authTime }),
      userId,
      tenantId: payload['custom:tenantId'],
      ...(typeof payload.origin_jti === 'string' && { originJti: payload.origin_jti }),
      tokenHash: createHash('sha256').update(bearer).digest('hex'),
      bearer,
    };
  } catch {
    return null;
  }
}

/** The identity USER row's key; its `accessEndedAt` ends every earlier sign-in. */
export const userRowKey = (userId: string): string => `USER#${userId}`;

/**
 * A session row exists only once the client registers it, so removal is also
 * stamped on the person and covers sign-ins that never registered.
 */
export function signedInBeforeAccessEnded(claims: RevocationClaims, user?: { accessEndedAt?: unknown } | null): boolean {
  return typeof user?.accessEndedAt === 'number' && claims.authTime !== undefined && claims.authTime <= user.accessEndedAt;
}

/** Where a service looks a session up. Throws on a failed read; the gate fails open. */
export interface SessionRevocationStore {
  isRevoked(claims: RevocationClaims): Promise<boolean>;
}

/**
 * CORE-9.B02 (SEC-10) — the revoked-session check every service runs on a
 * request: decode the bearer, ask the store, cache the answer per token for
 * a short window, refuse a revoked session with 401. Deliberately safe:
 * no bearer or an undecodable one passes (the auth guard rejects it), a
 * store error passes (a revoke gate must not cause an outage).
 */
export class SessionRevocationGate {
  private readonly logger: Logger;
  private readonly cache = new Map<string, { revoked: boolean; exp: number }>();
  private lastPrune = 0;

  constructor(
    private readonly store: SessionRevocationStore,
    private readonly opts: { name: string; ttlMs?: number; timeoutMs?: number; now?: () => number },
  ) {
    this.logger = new Logger(opts.name);
  }

  async check(bearer: string): Promise<void> {
    if (!bearer) return;
    const claims = revocationClaims(bearer);
    if (!claims) return;
    const now = (this.opts.now ?? Date.now)();
    const ttl = this.opts.ttlMs ?? 30_000;
    this.prune(now, ttl);

    const cached = this.cache.get(claims.tokenHash);
    let revoked: boolean;
    if (cached && cached.exp > now) {
      revoked = cached.revoked;
    } else {
      try {
        revoked = await this.answerInTime(claims, ttl);
      } catch (err: unknown) {
        this.logger.warn(`session-revoked check failed (allowing): ${err instanceof Error ? err.message : String(err)}`);
        revoked = false;
      }
      this.cache.set(claims.tokenHash, { revoked, exp: now + ttl });
    }
    if (revoked) {
      this.logger.warn(`Blocked revoked session for user ${claims.userId}`);
      throw new UnauthorizedException('Session has been revoked');
    }
  }

  /** Every signed-in request waits on this read, so a slow one is treated as a failed one. */
  private async answerInTime(claims: RevocationClaims, ttl: number): Promise<boolean> {
    const ms = this.opts.timeoutMs ?? 1_500;
    let timer: NodeJS.Timeout | undefined;
    const read = this.store.isRevoked(claims);
    // A late "revoked" (a cold start, say) still replaces the cached pass.
    void read.then(
      (revoked) => { if (revoked) this.cache.set(claims.tokenHash, { revoked, exp: (this.opts.now ?? Date.now)() + ttl }); },
      () => {},
    );
    try {
      return await Promise.race([
        read,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private prune(now: number, ttl: number): void {
    if (now - this.lastPrune < ttl) return;
    this.lastPrune = now;
    for (const [key, val] of this.cache) if (val.exp <= now) this.cache.delete(key);
  }
}
