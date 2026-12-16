import { BadRequestException, Injectable } from '@nestjs/common';
import {
  GetParameterCommand,
  ParameterNotFound,
  PutParameterCommand,
  SSMClient,
} from '@aws-sdk/client-ssm';
import { TenantClientCache } from '@app/auth/tenant-client-cache';
import { FinanceErrors } from '../common/errors/finance-errors';

/**
 * Gateway credentials live in SSM Parameter Store as one SecureString per
 * school and gateway, never in the finance table (#1943). The finance ABAC
 * role may only touch `<prefix>/<its tenant tag>/*`, so the tenant-tagged
 * client below cannot read another tenant's keys even if a caller passes a
 * foreign tenant id.
 */
export const GATEWAY_SECRETS_PREFIX = '/edforge/payment-gateways';

/** Standard-tier SecureString limit. */
const MAX_VALUE_BYTES = 4096;
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;

type SsmSend = Pick<SSMClient, 'send'>;

const tenantSsmClients = new TenantClientCache<SsmSend>(
  (credentials) => new SSMClient({ region: process.env.AWS_REGION || 'us-east-1', credentials, maxAttempts: 3 }),
);

export interface GatewaySecretsContext {
  tenantId: string;
  jwtToken: string;
}

export function gatewaySecretName(tenantId: string, schoolId: string, gateway: string): string {
  for (const [label, value] of [['tenantId', tenantId], ['schoolId', schoolId], ['gateway', gateway]] as const) {
    if (!SAFE_SEGMENT.test(value ?? '')) {
      throw new BadRequestException({ code: FinanceErrors.GATEWAY_CONFIG_INVALID, message: `Invalid ${label} for gateway credentials` });
    }
  }
  return `${GATEWAY_SECRETS_PREFIX}/${tenantId}/${schoolId}/${gateway}`;
}

@Injectable()
export class GatewaySecretsService {
  /** Replaced in specs; the tenant-tagged clients in the service. */
  clientFor: (tenantId: string, jwtToken: string) => Promise<SsmSend> = (tenantId, jwtToken) =>
    tenantSsmClients.get(tenantId, jwtToken);
  jobClientFor: (tenantId: string) => Promise<SsmSend> = (tenantId) => tenantSsmClients.getForTenant(tenantId);

  async put(
    context: GatewaySecretsContext,
    schoolId: string,
    gateway: string,
    credentials: Record<string, string>,
  ): Promise<string> {
    const name = gatewaySecretName(context.tenantId, schoolId, gateway);
    const value = JSON.stringify(credentials);
    if (Buffer.byteLength(value, 'utf8') > MAX_VALUE_BYTES) {
      throw new BadRequestException({ code: FinanceErrors.GATEWAY_CONFIG_INVALID, message: 'Gateway credentials are too large (4 KB limit)' });
    }
    const client = await this.clientFor(context.tenantId, context.jwtToken);
    await client.send(
      new PutParameterCommand({ Name: name, Value: value, Type: 'SecureString', Overwrite: true, Tier: 'Standard' }),
    );
    return name;
  }

  /** The stored credentials, or an empty map when none were saved. */
  async get(context: GatewaySecretsContext, schoolId: string, gateway: string): Promise<Record<string, string>> {
    return this.read(await this.clientFor(context.tenantId, context.jwtToken), context.tenantId, schoolId, gateway);
  }

  /** For background jobs with no operator token: a session tagged with the tenant alone. */
  async getForJob(tenantId: string, schoolId: string, gateway: string): Promise<Record<string, string>> {
    return this.read(await this.jobClientFor(tenantId), tenantId, schoolId, gateway);
  }

  private async read(client: SsmSend, tenantId: string, schoolId: string, gateway: string): Promise<Record<string, string>> {
    const name = gatewaySecretName(tenantId, schoolId, gateway);
    try {
      const res = await client.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
      const parsed: unknown = JSON.parse(res.Parameter?.Value ?? '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'string') out[k] = v;
      }
      return out;
    } catch (err) {
      if (err instanceof ParameterNotFound || (err as { name?: string })?.name === 'ParameterNotFound') return {};
      throw err;
    }
  }
}
