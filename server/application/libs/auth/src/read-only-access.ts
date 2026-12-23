import { Logger, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { revocationClaims, type RevocationClaims } from './session-revocation';

/**
 * #2395 — a read-only account (the review role): every service refuses its
 * writes, whatever the route, and audits each of its reads.
 *
 * The lock is a row of its own in the identity table, `USER#{userId}#ACCESS_LOCK`,
 * written when the owner grants review access and never lifted by ending it:
 * ending a review deactivates the review role (reads stop), the account stays
 * locked. The roles it reads under are an ordinary Principal + Accountant row,
 * so it reads exactly what those roles read; this gate is what refuses the writes.
 */
export const ACCESS_LOCK_SUFFIX = 'ACCESS_LOCK';

export function accessLockKey(userId: string): string {
  return `USER#${userId}#${ACCESS_LOCK_SUFFIX}`;
}

/** Where a service reads the lock. Throws on a failed read. */
export interface AccessLockStore {
  isReadOnly(claims: RevocationClaims): Promise<boolean>;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Writes a read-only account may still make: its own sign-in upkeep, and the
 * permission check the app asks before it draws a page. Nothing here changes
 * school data. Matched with any `/identity` prefix optional.
 */
export const READ_ONLY_WRITE_ALLOWLIST: readonly RegExp[] = [
  /^(\/identity)?\/auth\/(logout|refresh)$/,
  /^(\/identity)?\/sessions(\/.*)?$/,
  /^(\/identity)?\/users\/[^/]+\/security\/sessions(\/.*)?$/,
  /^(\/identity)?\/users\/[^/]+\/roles\/permissions\/check$/,
];

export const READ_ONLY_REFUSED = 'READ_ONLY_ACCESS';
export const READ_ONLY_CHECK_UNAVAILABLE = 'READ_ONLY_CHECK_UNAVAILABLE';

/**
 * Reads a review account never makes, though its Principal role would pass
 * them: private conversations, work handed to a leader (approvals), and care
 * records (health, incidents, counselor notes). Prefixes for the care records
 * are reserved here so their routes stay closed to it when they land.
 * Matched with any service prefix optional.
 */
export const READ_ONLY_HIDDEN_READS: readonly RegExp[] = [
  /^(\/academics)?\/messages\/conversations(\/.*)?$/,
  /^\/academics\/approvals(\/.*)?$/,
  /^(\/finance)?\/schools\/[^/]+\/approvals(\/.*)?$/,
  /(^|\/)(health-records|health-room|sick-bay|incidents|counselor-notes|watch-list)(\/|$)/,
];

export const READ_ONLY_HIDDEN = 'READ_ONLY_HIDDEN';

/** Pure: may a read-only account make this request? */
export function readOnlyAllows(method: string, path: string): boolean {
  const p = path.split('?')[0].replace(/\/+$/, '') || '/';
  if (SAFE_METHODS.has(method.toUpperCase())) return !READ_ONLY_HIDDEN_READS.some((re) => re.test(p));
  return READ_ONLY_WRITE_ALLOWLIST.some((re) => re.test(p));
}

/** One structured audit line per request a read-only account makes. Carries the route template, never ids or query values. */
export function readOnlyAuditLine(e: {
  action: 'REVIEW_READ' | 'REVIEW_READ_REFUSED' | 'REVIEW_WRITE_REFUSED';
  actor: string;
  tenantId: string;
  method: string;
  route: string;
  service: string;
  at: string;
}): string {
  return `AUDIT ${JSON.stringify({ audit: e })}`;
}

/**
 * The check every service runs on a request: decode the bearer (already
 * verified by the API Gateway authorizer), read the caller's lock (cached per
 * user for a short window), audit a locked caller's request, refuse its writes
 * with 403 `READ_ONLY_ACCESS`.
 *
 * Unlike the revocation and plan gates this one fails CLOSED for writes: when
 * the lock cannot be read, a write is refused with 503 (not cached) and a read
 * passes, logged. A read-only account must never write because a read failed.
 */
export class ReadOnlyAccessGate {
  private readonly logger: Logger;
  private readonly cache = new Map<string, { locked: boolean; exp: number }>();
  private lastPrune = 0;

  constructor(
    private readonly store: AccessLockStore,
    private readonly opts: {
      name: string;
      service: string;
      ttlMs?: number;
      now?: () => number;
      writeLine?: (line: string) => void;
    },
  ) {
    this.logger = new Logger(opts.name);
  }

  /** `path` is the request path; `route` the matched route template, for the audit line. */
  async check(bearer: string, method: string, path: string, route?: string): Promise<void> {
    if (!bearer) return;
    const claims = revocationClaims(bearer);
    if (!claims) return;
    const now = (this.opts.now ?? Date.now)();
    const ttl = this.opts.ttlMs ?? 60_000;
    this.prune(now, ttl);

    const key = `${claims.tenantId}|${claims.userId}`;
    const cached = this.cache.get(key);
    let locked: boolean;
    if (cached && cached.exp > now) {
      locked = cached.locked;
    } else {
      try {
        locked = await this.store.isReadOnly(claims);
        this.cache.set(key, { locked, exp: now + ttl });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (readOnlyAllows(method, path) && SAFE_METHODS.has(method.toUpperCase())) {
          this.logger.warn(`read-only check failed (read allowed, not cached): ${msg}`);
          return;
        }
        this.logger.warn(`read-only check failed (write refused, not cached): ${msg}`);
        throw new ServiceUnavailableException({
          code: READ_ONLY_CHECK_UNAVAILABLE,
          message: 'Could not confirm this account may write. Try again.',
        });
      }
    }
    if (!locked) return;

    const allowed = readOnlyAllows(method, path);
    (this.opts.writeLine ?? ((l: string) => this.logger.log(l)))(readOnlyAuditLine({
      action: allowed ? 'REVIEW_READ' : SAFE_METHODS.has(method.toUpperCase()) ? 'REVIEW_READ_REFUSED' : 'REVIEW_WRITE_REFUSED',
      actor: claims.userId,
      tenantId: claims.tenantId,
      method: method.toUpperCase(),
      route: route ?? 'unmatched',
      service: this.opts.service,
      at: new Date(now).toISOString(),
    }));
    if (!allowed) {
      if (SAFE_METHODS.has(method.toUpperCase())) {
        throw new ForbiddenException({ code: READ_ONLY_HIDDEN, message: 'A review account cannot open this.' });
      }
      throw new ForbiddenException({ code: READ_ONLY_REFUSED, message: 'This account can only view. Nothing was changed.' });
    }
  }

  /**
   * Whether the bearer's account is under the review lock, for services that
   * hide data from it inside an allowed read (sensitive tags). Shares the
   * check's cache. An unreadable lock reads as locked, so the hiding fails
   * closed; a token with no tenant claims is not a review account.
   */
  async isLocked(bearer: string): Promise<boolean> {
    const claims = bearer ? revocationClaims(bearer) : undefined;
    if (!claims) return false;
    const now = (this.opts.now ?? Date.now)();
    const ttl = this.opts.ttlMs ?? 60_000;
    const key = `${claims.tenantId}|${claims.userId}`;
    const cached = this.cache.get(key);
    if (cached && cached.exp > now) return cached.locked;
    try {
      const locked = await this.store.isReadOnly(claims);
      this.cache.set(key, { locked, exp: now + ttl });
      return locked;
    } catch (err: unknown) {
      this.logger.warn(`read-only check failed (treated as locked, not cached): ${err instanceof Error ? err.message : String(err)}`);
      return true;
    }
  }

  private prune(now: number, ttl: number): void {
    if (now - this.lastPrune < ttl) return;
    this.lastPrune = now;
    for (const [k, v] of this.cache) if (v.exp <= now) this.cache.delete(k);
  }
}
