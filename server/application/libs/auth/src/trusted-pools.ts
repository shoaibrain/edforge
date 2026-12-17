/**
 * #1785 — the user pools whose tokens the services accept: the shared BASIC
 * pool from the service environment, plus every tenant's own pool published
 * under the trusted-IdP path with its tenant (`tenantId`). A tenant pool's
 * tokens are pinned to that tenant, as the API authorizer pins them.
 *
 * The tenant set is read only when a token names an issuer other than the
 * shared pool, so the shared-pool path makes no SSM call. A failed read keeps
 * the last good set (or none) and is retried after a short back-off; it never
 * widens trust.
 */
import { GetParametersByPathCommand, SSMClient } from '@aws-sdk/client-ssm';

export const TENANT_IDP_PATH = '/edforge/tenant-idp/';

export interface TrustedPool {
  issuer: string;
  appClientId: string;
  /** Set for a tenant's own pool: its tokens must carry this `custom:tenantId`. */
  tenantId?: string;
}

interface Sender {
  send(command: unknown): Promise<any>;
}

export function issuerOf(region: string, userPoolId: string): string {
  return `https://cognito-idp.${region}.amazonaws.com/${userPoolId}`;
}

/** Tenant pools from the parameter values; entries without a tenant (the shared pool's own) are left to the service environment. */
export function tenantPoolsFrom(values: Array<string | undefined>, region: string): Map<string, TrustedPool> {
  const pools = new Map<string, TrustedPool>();
  const conflicted = new Set<string>();
  for (const raw of values) {
    let value: { userPoolId?: unknown; appClientId?: unknown; tenantId?: unknown };
    try {
      value = JSON.parse(raw ?? '');
    } catch {
      continue;
    }
    if (typeof value.userPoolId !== 'string' || typeof value.appClientId !== 'string' || typeof value.tenantId !== 'string' || !value.tenantId) continue;
    const issuer = issuerOf(region, value.userPoolId);
    const seen = pools.get(issuer);
    if (seen && (seen.tenantId !== value.tenantId || seen.appClientId !== value.appClientId)) conflicted.add(issuer);
    pools.set(issuer, { issuer, appClientId: value.appClientId, tenantId: value.tenantId });
  }
  for (const issuer of conflicted) pools.delete(issuer);
  return pools;
}

export class TrustedPools {
  static readonly TTL_MS = 300_000;
  static readonly BACKOFF_MS = 15_000;
  /** A set that cannot be re-read is dropped after this long, so a withdrawn pool cannot stay trusted. */
  static readonly MAX_STALE_MS = 900_000;

  private tenantPools = new Map<string, TrustedPool>();
  private loadedAt = -Infinity;
  private failedAt = -Infinity;
  private loading?: Promise<void>;

  constructor(
    private readonly shared: TrustedPool,
    private readonly region: string,
    private readonly ssm: Sender = new SSMClient({ region }),
    private readonly now: () => number = Date.now,
    private readonly path: string = TENANT_IDP_PATH,
  ) {}

  /** The trusted pool that issued tokens with this `iss`, or undefined. */
  async resolve(issuer: string | undefined): Promise<TrustedPool | undefined> {
    if (!issuer) return undefined;
    if (issuer === this.shared.issuer) return this.shared;
    await this.refresh();
    return this.tenantPools.get(issuer);
  }

  /**
   * The issuer of the tenant's own pool, if it has one. A token claiming that
   * tenant from any other pool (its old shared-pool account) is refused.
   */
  async ownPoolIssuerOf(tenantId: string | undefined): Promise<string | undefined> {
    if (!tenantId) return undefined;
    await this.refresh();
    for (const pool of this.tenantPools.values()) if (pool.tenantId === tenantId) return pool.issuer;
    return undefined;
  }

  private async refresh(): Promise<void> {
    const t = this.now();
    if (t - this.loadedAt < TrustedPools.TTL_MS || t - this.failedAt < TrustedPools.BACKOFF_MS) return;
    this.loading ??= this.load().finally(() => (this.loading = undefined));
    await this.loading;
  }

  private async load(): Promise<void> {
    try {
      const values: Array<string | undefined> = [];
      let token: string | undefined;
      do {
        const page = await this.ssm.send(new GetParametersByPathCommand({ Path: this.path, Recursive: false, NextToken: token }));
        for (const p of page.Parameters ?? []) values.push(p.Value);
        token = page.NextToken;
      } while (token);
      this.tenantPools = tenantPoolsFrom(values, this.region);
      this.tenantPools.delete(this.shared.issuer);
      this.loadedAt = this.now();
    } catch {
      this.failedAt = this.now();
      if (this.failedAt - this.loadedAt > TrustedPools.MAX_STALE_MS) this.tenantPools = new Map();
    }
  }
}
