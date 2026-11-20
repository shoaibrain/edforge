import { createHash } from 'crypto';
import { TokenVendingMachine } from './token-vending-machine';

export interface VendedCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}

interface Entry<C> {
  client: Promise<C>;
  expiresAt: number;
}

const SESSION_SECONDS = 3600;
// Lambda's maximum run time (15 min) plus 5 min for clock skew against STS. A
// worker may keep the client it was handed for its whole invocation (bulk
// receipt export does), so a cached client is only handed out while its
// credentials outlive any invocation that receives it.
export const REFRESH_BEFORE_EXPIRY_MS = 20 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 100;

/**
 * Reuses the client vended for a JWT instead of calling STS AssumeRole on
 * every DynamoDB access. The vended credentials are scoped by session tags
 * taken from the token's claims, so an entry is keyed on the token (as a
 * SHA-256 digest) plus the tenant id: it is only ever served back to a request
 * that carries the identical token.
 */
export class TenantClientCache<C> {
  private readonly entries = new Map<string, Entry<C>>();
  private tvm?: TokenVendingMachine;

  constructor(
    private readonly createClient: (credentials: VendedCredentials) => C,
    private readonly maxEntries: number = DEFAULT_MAX_ENTRIES,
  ) {}

  async get(tenantId: string, jwtToken: string): Promise<C> {
    return this.cached(`${createHash('sha256').update(jwtToken).digest('hex')}:${tenantId}`, () => this.vend(() => this.tvmFor().assumeRole(jwtToken, SESSION_SECONDS)));
  }

  /**
   * CORE-5.B01 — the client for a job acting in `tenantId` on a verified job
   * context, with no operator token: a session tagged with the tenant alone.
   */
  async getForTenant(tenantId: string): Promise<C> {
    return this.cached(`job:${tenantId}`, () => this.vend(() => this.tvmFor().assumeRoleForTenant(tenantId, SESSION_SECONDS)));
  }

  private tvmFor(): TokenVendingMachine {
    this.tvm ??= new TokenVendingMachine(false);
    return this.tvm;
  }

  private async cached(key: string, vend: () => Promise<{ client: C; expiresAt: number }>): Promise<C> {
    const now = Date.now();
    const cached = this.entries.get(key);
    if (cached) {
      this.entries.delete(key);
      if (cached.expiresAt > now) {
        this.entries.set(key, cached);
        return cached.client;
      }
    }
    for (const [staleKey, stale] of this.entries) {
      if (stale.expiresAt <= now) this.entries.delete(staleKey);
    }

    // Stored before the first await, so concurrent first calls share one AssumeRole.
    const entry = { expiresAt: Infinity } as Entry<C>;
    entry.client = vend().then(
      ({ client, expiresAt }) => {
        entry.expiresAt = expiresAt;
        return client;
      },
      (error: unknown) => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
        throw error;
      },
    );
    this.entries.set(key, entry);
    if (this.entries.size > this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value as string);
    }
    return entry.client;
  }

  private async vend(assume: () => Promise<string>): Promise<{ client: C; expiresAt: number }> {
    const creds = JSON.parse(await assume());
    return {
      client: this.createClient({
        accessKeyId: creds.AccessKeyId,
        secretAccessKey: creds.SecretAccessKey,
        sessionToken: creds.SessionToken,
      }),
      // A missing Expiration yields NaN, which never compares as fresh: the
      // client is used once and not reused.
      expiresAt: Date.parse(creds.Expiration) - REFRESH_BEFORE_EXPIRY_MS,
    };
  }
}
