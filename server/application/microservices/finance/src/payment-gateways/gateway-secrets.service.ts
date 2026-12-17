import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'crypto';
import {
  DeleteParameterCommand,
  GetParameterCommand,
  ParameterNotFound,
  PutParameterCommand,
  SSMClient,
} from '@aws-sdk/client-ssm';
import { TenantClientCache } from '@app/auth/tenant-client-cache';
import { FinanceErrors } from '../common/errors/finance-errors';

/**
 * Gateway credentials live in SSM Parameter Store as SecureStrings, never in
 * the finance table (#1943). Each save writes a NEW parameter
 * `<prefix>/<tenant>/<school>/<gateway>/v<random>` and the row's
 * `credentialsRef` is switched to it only once the version-checked row
 * update succeeds, so a failed or racing save never changes the live keys.
 * The finance ABAC role may only touch `<prefix>/<its tenant tag>/*`, so the
 * tenant-tagged client below cannot reach another tenant's keys.
 */
export const GATEWAY_SECRETS_PREFIX = '/edforge/payment-gateways';

/** Standard-tier SecureString limit. */
const MAX_VALUE_BYTES = 4096;
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
const VERSION_SEGMENT = /^v[0-9a-f]{16}$/;

type SsmSend = Pick<SSMClient, 'send'>;

const tenantSsmClients = new TenantClientCache<SsmSend>(
  (credentials) => new SSMClient({ region: process.env.AWS_REGION, credentials, maxAttempts: 3 }),
);

export interface GatewaySecretsContext {
  tenantId: string;
  jwtToken: string;
}

function invalid(message: string): BadRequestException {
  return new BadRequestException({ code: FinanceErrors.GATEWAY_CONFIG_INVALID, message });
}

/** The folder holding one school's credentials for one gateway. */
export function gatewaySecretBase(tenantId: string, schoolId: string, gateway: string): string {
  for (const [label, value] of [['tenantId', tenantId], ['schoolId', schoolId], ['gateway', gateway]] as const) {
    if (!SAFE_SEGMENT.test(value ?? '')) throw invalid(`Invalid ${label} for gateway credentials`);
  }
  return `${GATEWAY_SECRETS_PREFIX}/${tenantId}/${schoolId}/${gateway}`;
}

/** True when `ref` is a credentials parameter of exactly this tenant, school and gateway. */
export function isGatewaySecretRef(ref: string | undefined, tenantId: string, schoolId: string, gateway: string): ref is string {
  if (!ref) return false;
  const base = `${gatewaySecretBase(tenantId, schoolId, gateway)}/`;
  return ref.startsWith(base) && VERSION_SEGMENT.test(ref.slice(base.length));
}

@Injectable()
export class GatewaySecretsService {
  private readonly logger = new Logger(GatewaySecretsService.name);

  /** Replaced in specs; the tenant-tagged clients in the service. */
  clientFor: (tenantId: string, jwtToken: string) => Promise<SsmSend> = (tenantId, jwtToken) =>
    tenantSsmClients.get(tenantId, jwtToken);
  jobClientFor: (tenantId: string) => Promise<SsmSend> = (tenantId) => tenantSsmClients.getForTenant(tenantId);

  /** Writes the values to a new parameter and returns its name. The row is not touched. */
  async put(
    context: GatewaySecretsContext,
    schoolId: string,
    gateway: string,
    credentials: Record<string, string>,
  ): Promise<string> {
    const name = `${gatewaySecretBase(context.tenantId, schoolId, gateway)}/v${randomBytes(8).toString('hex')}`;
    const value = JSON.stringify(credentials);
    if (Buffer.byteLength(value, 'utf8') > MAX_VALUE_BYTES) {
      throw invalid('Gateway credentials are too large (4 KB limit)');
    }
    const client = await this.clientFor(context.tenantId, context.jwtToken);
    await client.send(
      new PutParameterCommand({ Name: name, Value: value, Type: 'SecureString', Overwrite: false, Tier: 'Standard' }),
    );
    return name;
  }

  /** The values at `ref`, or an empty map when the parameter is gone. */
  async get(context: GatewaySecretsContext, schoolId: string, gateway: string, ref: string): Promise<Record<string, string>> {
    this.assertRef(ref, context.tenantId, schoolId, gateway);
    return this.read(await this.clientFor(context.tenantId, context.jwtToken), ref);
  }

  /** For background jobs with no operator token: a session tagged with the tenant alone. */
  async getForJob(tenantId: string, schoolId: string, gateway: string, ref: string): Promise<Record<string, string>> {
    this.assertRef(ref, tenantId, schoolId, gateway);
    return this.read(await this.jobClientFor(tenantId), ref);
  }

  /** Best effort: a leftover parameter holds keys nobody points at, so a failure is only logged. */
  async remove(context: GatewaySecretsContext, schoolId: string, gateway: string, ref: string): Promise<void> {
    try {
      this.assertRef(ref, context.tenantId, schoolId, gateway);
      const client = await this.clientFor(context.tenantId, context.jwtToken);
      await client.send(new DeleteParameterCommand({ Name: ref }));
    } catch (err) {
      if ((err as { name?: string })?.name === 'ParameterNotFound') return;
      this.logger.warn({ action: 'payment_gateway.credentials_cleanup_failed', tenantId: context.tenantId, schoolId, gateway, error: (err as Error)?.message });
    }
  }

  private assertRef(ref: string, tenantId: string, schoolId: string, gateway: string): void {
    if (!isGatewaySecretRef(ref, tenantId, schoolId, gateway)) throw invalid('Gateway credentials reference does not match this school and gateway');
  }

  private async read(client: SsmSend, name: string): Promise<Record<string, string>> {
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
