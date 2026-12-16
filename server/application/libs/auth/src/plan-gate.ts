import { ForbiddenException, Logger } from '@nestjs/common';
import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { revocationClaims } from './session-revocation';

export type PlanLifecycleState = 'trial' | 'active' | 'overdue' | 'readonly' | 'suspended';

const KNOWN_STATES: readonly string[] = ['trial', 'active', 'overdue', 'readonly', 'suspended'];

/** What the gate needs from the tenant's plan row (`{tenantId}/PLAN` in the platform table). */
export interface TenantPlan {
  lifecycleState: PlanLifecycleState;
}

/** Where a service looks the plan up. Throws on a failed read; the gate fails open. */
export interface PlanStore {
  getPlan(tenantId: string, bearer: string): Promise<TenantPlan | null>;
}

/**
 * Writes a read-only tenant may still make: recording and refunding parents'
 * fee payments, and the fee follow-up record. Setup and new-module writes are
 * refused. Matched against the path with any `/finance` prefix optional.
 * Product call (#1958): owner to confirm; the default protects the school's own
 * cash collection.
 */
export const READONLY_WRITE_ALLOWLIST: readonly RegExp[] = [
  /^(\/finance)?\/schools\/[^/]+\/payments(\/manual|\/bulk-pdf-export)?$/,
  /^(\/finance)?\/schools\/[^/]+\/payments\/[^/]+\/(void|reconcile|refund)$/,
  /^(\/finance)?\/schools\/[^/]+\/refunds$/,
  /^(\/finance)?\/schools\/[^/]+\/refunds\/[^/]+\/(approve|reject|process|complete)$/,
  /^(\/finance)?\/schools\/[^/]+\/collection-notes$/,
];

/**
 * Sign-in upkeep stays open in every state, or a school could not even see why it is blocked.
 * `/internal/` routes are service-to-service events (enrollment-completed, enrollments-closed)
 * that carry the tenant's token; refusing them would drop billing and year-close events into the DLQ.
 */
export const SESSION_ALLOWLIST: readonly RegExp[] = [
  /^(\/(identity|academics|finance))?\/internal\/.+$/,
  /^\/auth\/(logout|refresh|me)$/,
  /^\/sessions(\/.*)?$/,
  /^\/users\/[^/]+\/security\/sessions(\/.*)?$/,
];

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface PlanRefusal {
  code: 'PLAN_READ_ONLY' | 'PLAN_SUSPENDED';
  message: string;
}

/** Pure: null when a request may proceed under a plan state, otherwise why not. */
export function planRefusal(state: PlanLifecycleState, method: string, path: string): PlanRefusal | null {
  const m = method.toUpperCase();
  const p = path.split('?')[0].replace(/\/+$/, '') || '/';
  if (SESSION_ALLOWLIST.some((re) => re.test(p))) return null;
  if (state === 'suspended') {
    return { code: 'PLAN_SUSPENDED', message: 'This school account is suspended' };
  }
  if (state === 'readonly' && !SAFE_METHODS.has(m) && !READONLY_WRITE_ALLOWLIST.some((re) => re.test(p))) {
    return { code: 'PLAN_READ_ONLY', message: 'This school account is read-only until its plan invoice is paid' };
  }
  return null;
}

/**
 * #1958 — the plan check every service runs on a request: decode the bearer,
 * read the tenant's plan row (cached per tenant for a short window), refuse
 * with 403 and a code the frontend can map. Deliberately safe, like the
 * session-revocation gate: no bearer, no plan row (every tenant that predates
 * sign-up has none), an unknown state, or a store error all pass, so a billing
 * read can never cause an outage.
 */
export class PlanGate {
  private readonly logger: Logger;
  private readonly cache = new Map<string, { state: PlanLifecycleState | null; exp: number }>();
  private lastPrune = 0;

  constructor(
    private readonly store: PlanStore,
    private readonly opts: { name: string; ttlMs?: number; now?: () => number },
  ) {
    this.logger = new Logger(opts.name);
  }

  async check(bearer: string, method: string, path: string): Promise<void> {
    if (!bearer) return;
    // The claims are decoded, not verified: that is safe only because the API Gateway authorizer has already verified the JWT.
    const claims = revocationClaims(bearer);
    if (!claims) return;
    const now = (this.opts.now ?? Date.now)();
    const ttl = this.opts.ttlMs ?? 60_000;
    this.prune(now, ttl);

    const cached = this.cache.get(claims.tenantId);
    let state: PlanLifecycleState | null;
    if (cached && cached.exp > now) {
      state = cached.state;
    } else {
      try {
        const plan = await this.store.getPlan(claims.tenantId, bearer);
        const raw = plan?.lifecycleState;
        if (raw && !KNOWN_STATES.includes(raw)) this.logger.warn(`unknown plan state '${raw}' (allowing)`);
        state = raw && KNOWN_STATES.includes(raw) ? raw : null;
      } catch (err: unknown) {
        this.logger.warn(`plan check failed (allowing): ${err instanceof Error ? err.message : String(err)}`);
        state = null;
      }
      this.cache.set(claims.tenantId, { state, exp: now + ttl });
    }
    if (!state) return;
    const refusal = planRefusal(state, method, path);
    if (refusal) {
      this.logger.warn(`Blocked ${method} ${path.split('?')[0]} for tenant ${claims.tenantId}: ${refusal.code}`);
      throw new ForbiddenException({ code: refusal.code, message: refusal.message });
    }
  }

  private prune(now: number, ttl: number): void {
    if (now - this.lastPrune < ttl) return;
    this.lastPrune = now;
    for (const [key, val] of this.cache) if (val.exp <= now) this.cache.delete(key);
  }
}

/** Reads `{tenantId}/PLAN` with the caller's tenant-vended session: GetItem on the platform table, bound by LeadingKeys. */
export class PlatformPlanReader implements PlanStore {
  constructor(
    private readonly clientFor: (tenantId: string, bearer: string) => Promise<DynamoDBDocumentClient>,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async getPlan(tenantId: string, bearer: string): Promise<TenantPlan | null> {
    const client = await this.clientFor(tenantId, bearer);
    const out = await client.send(new GetCommand({
      TableName: this.env.PLATFORM_TABLE_NAME || 'edforge-platform-basic',
      Key: { pk: tenantId, sk: 'PLAN' },
      ProjectionExpression: 'lifecycleState',
    }));
    return out.Item ? { lifecycleState: out.Item.lifecycleState as PlanLifecycleState } : null;
  }
}
