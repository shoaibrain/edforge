import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import {
  GatewayConfigEntity,
  ResolvedGatewayConfig,
  createGatewayConfigEntity,
} from '../common/entities/gateway-config.entity';
import { FinanceErrors } from '../common/errors/finance-errors';
import { GatewaySecretsService } from './gateway-secrets.service';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext } from '../common/entities/base.entity';
import type { PaymentGateway, PaymentGatewayPublicConfig, PaymentGatewayConfig, SaveGatewayConfigDto } from '@aibrains/shared-types';

/** Cache TTL in ms (5 minutes) */
const CONFIG_CACHE_TTL = 5 * 60 * 1000;

/** What the admin screen gets back for every stored value; sending it again keeps the value. */
export const MASKED_CREDENTIAL = '****';
const CREDENTIAL_KEY = /^[A-Za-z0-9_]{1,64}$/;

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

@Injectable()
export class PaymentGatewaysService {
  private readonly logger = new Logger(PaymentGatewaysService.name);
  private readonly configCache = new Map<string, CacheEntry<ResolvedGatewayConfig>>();

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly gatewaySecrets: GatewaySecretsService,
  ) {}

  /**
   * List enabled gateways for a school (public — no credentials).
   * Used by parents/students to see available payment methods.
   */
  async listEnabled(
    schoolId: string,
    context: RequestContext,
  ): Promise<PaymentGatewayPublicConfig[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);

    const result = await this.dynamoDBClient.queryGSI<GatewayConfigEntity>(
      client,
      'GSI1',
      gsi1pk,
      'GATEWAY_CONFIG',
      'begins_with',
      'isEnabled = :enabled',
      { ':enabled': true },
    );

    return result.items
      .sort((a, b) => a.displayOrder - b.displayOrder)
      .map(this.toPublicConfig);
  }

  /**
   * List all gateway configs for a school (admin view).
   * Only credential field names come back, each valued '****'.
   */
  async listAll(
    schoolId: string,
    context: RequestContext,
  ): Promise<PaymentGatewayConfig[]> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const gsi1pk = GSIKeyBuilder.schoolScope(context.tenantId, schoolId);

    const result = await this.dynamoDBClient.queryGSI<GatewayConfigEntity>(
      client,
      'GSI1',
      gsi1pk,
      'GATEWAY_CONFIG',
      'begins_with',
    );

    return result.items
      .sort((a, b) => a.displayOrder - b.displayOrder)
      .map(this.toAdminConfig);
  }

  /**
   * Save (upsert) a gateway configuration.
   * Credential values go to SSM SecureString; the table row keeps only their
   * names (#1943). A value sent as '****' or '' keeps the stored one.
   */
  async save(
    schoolId: string,
    gateway: PaymentGateway,
    dto: SaveGatewayConfigDto,
    context: RequestContext,
  ): Promise<PaymentGatewayConfig> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.gatewayConfig(schoolId, gateway);

    const existing = await this.dynamoDBClient.getItem<GatewayConfigEntity>(
      client,
      context.tenantId,
      entityKey,
    );

    const { credentials, changedKeys } = await this.mergeCredentials(dto.credentials ?? {}, existing, schoolId, gateway, context);
    const credentialKeys = Object.keys(credentials).sort();
    const credentialsRef = await this.gatewaySecrets.put(context, schoolId, gateway, credentials);

    let saved: GatewayConfigEntity;
    if (existing) {
      const now = new Date().toISOString();
      saved = await this.dynamoDBClient.updateItem<GatewayConfigEntity>(
        client,
        context.tenantId,
        entityKey,
        'SET isEnabled = :enabled, isTestMode = :testMode, displayName = :name, displayOrder = :order, credentialKeys = :keys, credentialsRef = :ref, updatedAt = :now, updatedBy = :userId, #v = #v + :one REMOVE credentials',
        {
          ':enabled': dto.isEnabled,
          ':testMode': dto.isTestMode,
          ':name': dto.displayName || existing.displayName,
          ':order': dto.displayOrder ?? existing.displayOrder,
          ':keys': credentialKeys,
          ':ref': credentialsRef,
          ':now': now,
          ':userId': context.userId,
          ':one': 1,
          ':currentVersion': existing.version,
        },
        '#v = :currentVersion',
        { '#v': 'version' },
      );
    } else {
      saved = createGatewayConfigEntity(
        context.tenantId,
        schoolId,
        gateway,
        {
          isEnabled: dto.isEnabled,
          isTestMode: dto.isTestMode,
          displayName: dto.displayName,
          displayOrder: dto.displayOrder,
          credentialKeys,
          credentialsRef,
        },
        context.userId,
      );
      await this.dynamoDBClient.putItem(client, saved);
    }

    this.configCache.delete(`${context.tenantId}#${schoolId}#${gateway}`);
    // Audit trail: who changed which fields; never the values.
    this.logger.log({
      action: 'payment_gateway.credentials_saved',
      tenantId: context.tenantId,
      schoolId,
      gateway,
      userId: context.userId,
      isEnabled: dto.isEnabled,
      isTestMode: dto.isTestMode,
      credentialKeys,
      changedKeys,
      created: !existing,
    });

    return this.toAdminConfig(saved);
  }

  private async mergeCredentials(
    incoming: Record<string, string>,
    existing: GatewayConfigEntity | undefined,
    schoolId: string,
    gateway: PaymentGateway,
    context: RequestContext,
  ): Promise<{ credentials: Record<string, string>; changedKeys: string[] }> {
    for (const key of Object.keys(incoming)) {
      if (!CREDENTIAL_KEY.test(key)) {
        throw new BadRequestException({ code: FinanceErrors.GATEWAY_CONFIG_INVALID, message: `Invalid credential field '${key.slice(0, 64)}'` });
      }
    }
    const keepsStored = (v: string) => v === MASKED_CREDENTIAL || v === '';
    const needsStored = existing?.credentialsRef && Object.values(incoming).some(keepsStored);
    const stored = needsStored ? await this.gatewaySecrets.get(context, schoolId, gateway) : {};

    const credentials: Record<string, string> = {};
    const changedKeys: string[] = [];
    for (const [key, value] of Object.entries(incoming)) {
      if (keepsStored(value)) {
        if (stored[key] !== undefined) credentials[key] = stored[key];
      } else {
        credentials[key] = value;
        changedKeys.push(key);
      }
    }
    return { credentials, changedKeys: changedKeys.sort() };
  }

  /**
   * Get a gateway config with its credentials (internal — payment initiation
   * and verification only; never return it from a controller).
   * Uses in-memory cache with 5-min TTL to reduce DynamoDB and SSM reads during payment flows.
   */
  async getEntity(
    schoolId: string,
    gateway: PaymentGateway,
    context: RequestContext,
  ): Promise<ResolvedGatewayConfig> {
    const cacheKey = `${context.tenantId}#${schoolId}#${gateway}`;
    const cached = this.configCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }

    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.gatewayConfig(schoolId, gateway);

    const entity = await this.dynamoDBClient.getItem<GatewayConfigEntity>(
      client,
      context.tenantId,
      entityKey,
    );
    if (!entity) throw new NotFoundException(`Gateway config for ${gateway} not found`);

    const credentials = entity.credentialsRef ? await this.gatewaySecrets.get(context, schoolId, gateway) : {};
    const resolved = resolveGatewayConfig(entity, credentials);

    this.configCache.set(cacheKey, { data: resolved, expiresAt: Date.now() + CONFIG_CACHE_TTL });
    return resolved;
  }

  private toPublicConfig(entity: GatewayConfigEntity): PaymentGatewayPublicConfig {
    return {
      id: entity.configId,
      schoolId: entity.schoolId,
      gateway: entity.gateway,
      isEnabled: entity.isEnabled,
      isTestMode: entity.isTestMode,
      displayName: entity.displayName,
      displayOrder: entity.displayOrder,
    };
  }

  private toAdminConfig(entity: GatewayConfigEntity): PaymentGatewayConfig {
    // Names only, each masked; a legacy plaintext row shows its names too so
    // the admin sees which fields to re-enter.
    const maskedCredentials: Record<string, string> = {};
    for (const key of entity.credentialKeys ?? Object.keys(entity.credentials ?? {})) {
      maskedCredentials[key] = MASKED_CREDENTIAL;
    }

    return {
      id: entity.configId,
      schoolId: entity.schoolId,
      gateway: entity.gateway,
      isEnabled: entity.isEnabled,
      isTestMode: entity.isTestMode,
      displayName: entity.displayName,
      displayOrder: entity.displayOrder,
      credentials: maskedCredentials,
    };
  }
}

/**
 * Attach SSM credentials to a row. An enabled gateway with no stored
 * credentials (including a pre-#1943 plaintext row, whose values are never
 * used) is refused: the admin must re-enter the keys.
 */
export function resolveGatewayConfig(
  entity: GatewayConfigEntity,
  credentials: Record<string, string>,
): ResolvedGatewayConfig {
  const { credentials: _legacy, ...row } = entity;
  if (entity.isEnabled && Object.keys(credentials).length === 0) {
    throw new BadRequestException({
      code: FinanceErrors.GATEWAY_CREDENTIALS_MISSING,
      message: `Gateway '${entity.gateway}' has no stored credentials; re-enter them in payment settings`,
    });
  }
  return { ...row, credentials };
}
