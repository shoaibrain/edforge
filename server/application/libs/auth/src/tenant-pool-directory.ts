/**
 * #1785 — which Cognito user pool holds a tenant's users: the tenant's own
 * pool when one is published at `/edforge/tenant-idp/pool-<tenantId>` for
 * that tenant, otherwise the shared BASIC pool (`COGNITO_USER_POOL_ID`).
 *
 * Only a missing parameter means the shared pool. Any other read failure,
 * AccessDenied included, throws: writing a user into the wrong pool is worse
 * than a retried request.
 */
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

const TENANT_IDP_PATH = '/edforge/tenant-idp/';

interface Sender {
  send(command: unknown): Promise<any>;
}

export interface TenantPoolRef {
  userPoolId: string;
  appClientId: string;
  /** Set while users are still moving in from the shared pool: sign-in must use USER_PASSWORD_AUTH so the migration trigger runs. */
  migrating?: true;
}

export class TenantPoolDirectory {
  static readonly TTL_MS = 300_000;

  private readonly cache = new Map<string, { pool?: TenantPoolRef; at: number }>();

  constructor(
    private readonly sharedPool: () => TenantPoolRef = () => ({ userPoolId: process.env.COGNITO_USER_POOL_ID ?? '', appClientId: process.env.COGNITO_CLIENT_ID ?? '' }),
    private readonly ssm: Sender = new SSMClient({}),
    private readonly now: () => number = Date.now,
  ) {}

  async poolFor(tenantId: string): Promise<TenantPoolRef> {
    const hit = this.cache.get(tenantId);
    if (hit && this.now() - hit.at < TenantPoolDirectory.TTL_MS) return hit.pool ?? this.sharedPool();
    const pool = await this.ownPool(tenantId);
    this.cache.set(tenantId, { pool, at: this.now() });
    return pool ?? this.sharedPool();
  }

  async userPoolIdFor(tenantId: string): Promise<string> {
    return (await this.poolFor(tenantId)).userPoolId;
  }

  private async ownPool(tenantId: string): Promise<TenantPoolRef | undefined> {
    if (!tenantId) return undefined;
    let raw: string | undefined;
    try {
      raw = (await this.ssm.send(new GetParameterCommand({ Name: `${TENANT_IDP_PATH}pool-${tenantId}` }))).Parameter?.Value;
    } catch (err) {
      if ((err as { name?: string })?.name === 'ParameterNotFound') return undefined;
      throw err;
    }
    const value = JSON.parse(raw ?? '{}');
    if (value.tenantId !== tenantId || typeof value.userPoolId !== 'string' || !value.userPoolId || typeof value.appClientId !== 'string' || !value.appClientId) {
      throw new Error(`tenant-idp parameter of ${tenantId} is malformed or names another tenant`);
    }
    return { userPoolId: value.userPoolId, appClientId: value.appClientId, ...(value.migrating === true && { migrating: true as const }) };
  }
}

let shared: TenantPoolDirectory | undefined;

/** The process-wide directory for the service's shared pool. */
export function tenantPoolDirectory(): TenantPoolDirectory {
  shared ??= new TenantPoolDirectory();
  return shared;
}

/** Tests only: replace the process-wide directory. */
export function setTenantPoolDirectory(directory: TenantPoolDirectory | undefined): void {
  shared = directory;
}
