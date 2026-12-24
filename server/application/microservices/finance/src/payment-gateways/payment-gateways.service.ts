import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { COUNTER_METHODS, paymentGatewayEnum } from '@aibrains/shared-types';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import {
  GatewayConfigEntity,
  ResolvedGatewayConfig,
  createGatewayConfigEntity,
} from '../common/entities/gateway-config.entity';
import { CounterMethodsEntity, createCounterMethodsEntity } from '../common/entities/counter-methods.entity';
import { financeFlagOn } from '../common/flags/finance-flags';
import { FinanceErrors } from '../common/errors/finance-errors';
import { GatewaySecretsService } from './gateway-secrets.service';
import { EntityKeyBuilder, GSIKeyBuilder, RequestContext } from '../common/entities/base.entity';
import type {
  CounterMethod,
  CounterMethodSwitches,
  CounterMethodsResponse,
  PaymentGateway,
  PaymentGatewayPublicConfig,
  PaymentGatewayConfig,
  SaveCounterMethodsDto,
  SaveGatewayConfigDto,
} from '@aibrains/shared-types';

/** Cache TTL in ms (5 minutes) */
const CONFIG_CACHE_TTL = 5 * 60 * 1000;

/** What the admin screen gets back for every stored value; sending it again keeps the value. */
export const MASKED_CREDENTIAL = '****';
const CREDENTIAL_KEY = /^[A-Za-z0-9_]{1,64}$/;

const ALL_COUNTER_METHODS_ON: CounterMethodSwitches = { cash: true, cheque: true, bank_transfer: true };
const COUNTER_METHOD_LABEL: Record<CounterMethod, string> = { cash: 'Cash', cheque: 'Cheque', bank_transfer: 'Bank transfer' };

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
   * Credential values go to a new SSM SecureString; the table row keeps only
   * their names and the parameter name (#1943). A value sent as '****' or ''
   * keeps the stored one (from SSM, or from a pre-#1943 plaintext row, which
   * this save then moves to SSM). The row update is version-checked and only
   * then points at the new parameter, so a failed or losing save leaves the
   * live keys untouched.
   */
  async save(
    schoolId: string,
    gateway: PaymentGateway,
    dto: SaveGatewayConfigDto,
    context: RequestContext,
  ): Promise<PaymentGatewayConfig> {
    if (!paymentGatewayEnum.safeParse(gateway).success) {
      throw new BadRequestException({ code: FinanceErrors.GATEWAY_CONFIG_INVALID, message: `Unknown gateway '${String(gateway).slice(0, 32)}'` });
    }
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.gatewayConfig(schoolId, gateway);

    const existing = await this.dynamoDBClient.getItem<GatewayConfigEntity>(
      client,
      context.tenantId,
      entityKey,
    );

    const { credentials, changedKeys } = await this.mergeCredentials(dto.credentials ?? {}, existing, schoolId, gateway, context);
    const credentialKeys = Object.keys(credentials).sort();
    if (dto.isEnabled && credentialKeys.length === 0) {
      throw new BadRequestException({ code: FinanceErrors.GATEWAY_CREDENTIALS_MISSING, message: 'Enter the gateway credentials before enabling it' });
    }
    const credentialsRef = await this.gatewaySecrets.put(context, schoolId, gateway, credentials);

    let saved: GatewayConfigEntity;
    try {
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
        await this.dynamoDBClient.putItem(client, saved, 'attribute_not_exists(entityKey)');
      }
    } catch (err) {
      await this.gatewaySecrets.remove(context, schoolId, gateway, credentialsRef);
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') {
        throw new ConflictException('Gateway settings were changed by another request. Reload and save again.');
      }
      throw err;
    }

    if (existing?.credentialsRef && existing.credentialsRef !== credentialsRef) {
      await this.gatewaySecrets.remove(context, schoolId, gateway, existing.credentialsRef);
    }
    // Clears this instance only; other warm instances pick up new keys within CONFIG_CACHE_TTL.
    this.configCache.delete(`${context.tenantId}#${schoolId}#${gateway}`);
    // Audit trail: who changed which fields; never the values. SSM PutParameter is also in CloudTrail.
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
    let stored: Record<string, string> = {};
    if (Object.values(incoming).some(keepsStored)) {
      // A row still holding plaintext (before the migration's remove phase) may
      // have been saved by the old code after the copy, so its plaintext wins.
      stored = existing?.credentials
        ? legacyStrings(existing.credentials)
        : existing?.credentialsRef
          ? await this.gatewaySecrets.get(context, schoolId, gateway, existing.credentialsRef)
          : {};
    }

    const credentials: Record<string, string> = {};
    const changedKeys: string[] = [];
    for (const [key, value] of Object.entries(incoming)) {
      if (!keepsStored(value)) {
        credentials[key] = value;
        changedKeys.push(key);
      } else if (stored[key] !== undefined) {
        credentials[key] = stored[key];
      } else if (value === MASKED_CREDENTIAL) {
        throw new BadRequestException({
          code: FinanceErrors.GATEWAY_CREDENTIALS_MISSING,
          message: `No stored value for '${key}'; enter it again`,
        });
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

    const credentials = entity.credentialsRef
      ? await this.gatewaySecrets.get(context, schoolId, gateway, entity.credentialsRef)
      : {};
    const resolved = resolveGatewayConfig(entity, credentials);

    this.configCache.set(cacheKey, { data: resolved, expiresAt: Date.now() + CONFIG_CACHE_TTL });
    return resolved;
  }

  /**
   * #2358 — the counter ways of paying the school takes. With
   * `finCounterMethods` off, or nothing saved, all three are on.
   */
  async getCounterMethods(schoolId: string, context: RequestContext): Promise<CounterMethodsResponse> {
    const switchOn = await financeFlagOn('finCounterMethods', context.tenantId);
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const row = await this.dynamoDBClient.getItem<CounterMethodsEntity>(
      client,
      context.tenantId,
      EntityKeyBuilder.counterMethods(schoolId),
    );
    return toCounterMethodsResponse(schoolId, switchOn, row);
  }

  /** Callers sit behind FinanceFlagGuard('finCounterMethods'). */
  async saveCounterMethods(
    schoolId: string,
    dto: SaveCounterMethodsDto,
    context: RequestContext,
  ): Promise<CounterMethodsResponse> {
    const client = await this.dynamoDBClient.getClient(context.tenantId, context.jwtToken);
    const entityKey = EntityKeyBuilder.counterMethods(schoolId);
    const existing = await this.dynamoDBClient.getItem<CounterMethodsEntity>(
      client,
      context.tenantId,
      entityKey,
      { consistentRead: true },
    );
    if (dto.version !== undefined && dto.version !== (existing?.version ?? 0)) {
      throw new ConflictException({
        code: FinanceErrors.CONCURRENT_UPDATE,
        message: 'The ways of paying were changed by someone else. Reload and save again.',
      });
    }
    const methods: CounterMethodSwitches = {
      cash: dto.methods.cash,
      cheque: dto.methods.cheque,
      bank_transfer: dto.methods.bank_transfer,
    };
    let saved: CounterMethodsEntity;
    try {
      if (existing) {
        saved = await this.dynamoDBClient.updateItem<CounterMethodsEntity>(
          client,
          context.tenantId,
          entityKey,
          'SET methods = :methods, updatedAt = :now, updatedBy = :userId, #v = #v + :one',
          {
            ':methods': methods,
            ':now': new Date().toISOString(),
            ':userId': context.userId,
            ':one': 1,
            ':currentVersion': existing.version,
          },
          '#v = :currentVersion',
          { '#v': 'version' },
        );
      } else {
        saved = createCounterMethodsEntity(context.tenantId, schoolId, methods, context.userId);
        await this.dynamoDBClient.putItem(client, saved, 'attribute_not_exists(entityKey)');
      }
    } catch (err) {
      const name = (err as { name?: string })?.name;
      if (err instanceof ConflictException || name === 'ConditionalCheckFailedException') {
        throw new ConflictException({
          code: FinanceErrors.CONCURRENT_UPDATE,
          message: 'The ways of paying were changed by someone else. Reload and save again.',
        });
      }
      throw err;
    }
    this.logger.log({
      action: 'counter_methods.saved',
      tenantId: context.tenantId,
      schoolId,
      userId: context.userId,
      methods,
      created: !existing,
    });
    return toCounterMethodsResponse(schoolId, true, saved);
  }

  /**
   * #2358 — refuses a counter payment by a method the school switched off.
   * No-op while `finCounterMethods` is off, with nothing saved, or for a
   * method outside cash, cheque and bank transfer.
   */
  async assertCounterMethodAllowed(schoolId: string, gateway: PaymentGateway, context: RequestContext): Promise<void> {
    if (!(COUNTER_METHODS as readonly string[]).includes(gateway)) return;
    const { methods } = await this.getCounterMethods(schoolId, context);
    const method = gateway as CounterMethod;
    if (methods[method]) return;
    throw new BadRequestException({
      code: FinanceErrors.COUNTER_METHOD_DISABLED,
      message: `${COUNTER_METHOD_LABEL[method]} payments are switched off for this school`,
      params: { method },
    });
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

function toCounterMethodsResponse(
  schoolId: string,
  switchOn: boolean,
  row: CounterMethodsEntity | null,
): CounterMethodsResponse {
  const base = { schoolId, switchOn, saved: !!row };
  const methods = switchOn && row ? { ...ALL_COUNTER_METHODS_ON, ...row.methods } : { ...ALL_COUNTER_METHODS_ON };
  return row ? { ...base, methods, updatedAt: row.updatedAt, version: row.version } : { ...base, methods };
}

function legacyStrings(map: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  // The old save stored whatever was sent, so a literal mask is not a key.
  for (const [k, v] of Object.entries(map ?? {})) if (typeof v === 'string' && v !== MASKED_CREDENTIAL && v !== '') out[k] = v;
  return out;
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
