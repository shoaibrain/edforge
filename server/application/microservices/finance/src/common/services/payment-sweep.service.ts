/**
 * Payment Sweep Service
 *
 * Every 30 minutes, asks the provider about each gateway payment that has been
 * pending for over 30 minutes:
 *   - confirmed → the payment, its bill and the ledger are written together
 *     (PaymentsService.settleFromSweep, the same write as verify)
 *   - refused, expired or cancelled by the provider → marked failed
 *   - anything else (no answer, an error, still pending) → left pending and
 *     asked again next time
 *
 * Uses the system DynamoDB client (not tenant-scoped TVM) since this is a
 * background job with IAM role permissions, not a user-initiated request.
 */

import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { DynamoDBDocumentClient, ScanCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClientService } from './dynamodb-client.service';
import { GatewayAdapterRegistryService } from '../../payment-gateways/adapters/gateway-adapter-registry.service';
import { PaymentsService, providerCallbackData } from '../../payments/payments.service';
import { PaymentEntity } from '../entities/payment.entity';
import { GatewayConfigEntity } from '../entities/gateway-config.entity';
import { GatewaySecretsService } from '../../payment-gateways/gateway-secrets.service';
import { resolveGatewayConfig } from '../../payment-gateways/payment-gateways.service';

import { EntityKeyBuilder, GSIKeyBuilder } from '../entities/base.entity';
import type { GatewayVerifyResult } from '../../payment-gateways/adapters/gateway-adapter.interface';
import { isLambdaRuntime } from '@app/common-utils';

/** Payments pending longer than this are considered abandoned (30 min) */
const STALE_THRESHOLD_MS = 30 * 60 * 1000;

/** Sweep interval (30 min) */
const SWEEP_INTERVAL_MS = 30 * 60 * 1000;

/** Timeout for gateway verification call (10 seconds) */
const GATEWAY_VERIFY_TIMEOUT_MS = 10_000;

/** Maximum items to process per run — safety guard against runaway scans */
const MAX_ITEMS = 50_000;

export class CredentialsUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`Gateway credentials unavailable: ${(cause as Error)?.message ?? String(cause)}`);
    this.name = 'CredentialsUnavailableError';
  }
}

@Injectable()
export class PaymentSweepService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PaymentSweepService.name);
  private intervalHandle: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly dynamoDBClient: DynamoDBClientService,
    private readonly gatewayRegistry: GatewayAdapterRegistryService,
    private readonly gatewaySecrets: GatewaySecretsService,
    private readonly payments: PaymentsService,
  ) {}

  onModuleInit() {
    if (isLambdaRuntime()) {
      this.logger.log('Payment sweep timer not started: Lambda runtime (EventBridge Scheduler owns this cadence)');
      return;
    }
    // Only run sweep in production-like environments
    if (process.env.DISABLE_PAYMENT_SWEEP === 'true') {
      this.logger.log('Payment sweep disabled by DISABLE_PAYMENT_SWEEP env var');
      return;
    }

    this.logger.log(`Payment sweep scheduled every ${SWEEP_INTERVAL_MS / 60000} minutes`);
    this.intervalHandle = setInterval(() => {
      this.runOnce().catch(err =>
        this.logger.error({ action: 'payment.sweep_error', error: err.message }),
      );
    }, SWEEP_INTERVAL_MS);
  }

  onModuleDestroy() {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }

  /**
   * Find and resolve stale pending payments.
   * This is safe to call concurrently — each update uses optimistic locking.
   *
   * For each stale pending payment:
   * 1. Check the gateway for real payment status
   * 2. If completed at gateway → mark completed + log for reconciliation
   * 3. If failed/not found/timeout → mark as failed (expired)
   */
  /**
   * Cost-redesign C3.2 — the unit of work the timer runs, callable by name
   * from the scheduled Lambda entry (finance/src/scheduled.ts). The interval
   * and the startup timer call this, never the method below directly.
   */
  runOnce(): ReturnType<PaymentSweepService['sweep']> {
    return this.sweep();
  }

  async sweep(): Promise<{ processed: number; expired: number; completed: number; error?: string }> {
    this.logger.log({ action: 'payment.sweep_start' });
    let processed = 0;
    let expired = 0;
    let completed = 0;

    try {
      const cutoff = new Date(Date.now() - STALE_THRESHOLD_MS).toISOString();
      const client = this.dynamoDBClient.getSystemClient();
      const tableName = this.dynamoDBClient.getTableName();

      // Scan GSI1 for pending payments older than cutoff.
      // GSI1SK for payments is: PAYMENT#{status}#{timestamp}
      // Using begins_with on gsi1sk narrows to pending payments only.
      let lastKey: Record<string, any> | undefined;

      do {
        const result = await client.send(new ScanCommand({
          TableName: tableName,
          IndexName: 'GSI1',
          FilterExpression:
            'begins_with(gsi1sk, :pendingPrefix) AND createdAt < :cutoff',
          ExpressionAttributeValues: {
            ':pendingPrefix': 'PAYMENT#pending',
            ':cutoff': cutoff,
          },
          ExclusiveStartKey: lastKey,
          Limit: 500, // Process in manageable pages
        }));

        const payments = (result.Items || []) as PaymentEntity[];
        processed += payments.length;

        for (const listed of payments) {
          try {
            // The index can lag, and lists neither the split nor the provider's reference.
            const payment = (await client.send(new GetCommand({
              TableName: tableName,
              Key: { tenantId: listed.tenantId, entityKey: listed.entityKey },
              ConsistentRead: true,
            }))).Item as PaymentEntity | undefined;
            if (payment?.status !== 'pending') continue;

            const gatewayResult = await this.checkGatewayStatus(client, payment);

            if (gatewayResult?.success) {
              await this.payments.settleFromSweep(client, payment, gatewayResult.gatewayTransactionId);
              completed++;
              this.logger.log({
                action: 'payment.sweep_completed_from_gateway',
                paymentId: payment.paymentId,
                schoolId: payment.schoolId,
                gateway: payment.gateway,
                amount: payment.amount,
                gatewayTransactionId: gatewayResult.gatewayTransactionId,
              });
            } else if (gatewayResult?.status === 'failed' || gatewayResult?.status === 'cancelled') {
              await this.expirePayment(client, payment);
              expired++;
              this.logger.log({
                action: 'payment.sweep_expired',
                paymentId: payment.paymentId,
                schoolId: payment.schoolId,
                gateway: payment.gateway,
                createdAt: payment.createdAt,
              });
            }
          } catch (err: any) {
            // ConditionalCheckFailedException means another process already updated it — skip
            if (err.name === 'ConditionalCheckFailedException') {
              this.logger.debug({
                action: 'payment.sweep_skip_version_conflict',
                paymentId: listed.paymentId,
              });
              continue;
            }
            // Still pending: a confirmed payment its bill can no longer take stays here for finance staff.
            this.logger.warn({
              action: 'payment.sweep_resolve_failed',
              paymentId: listed.paymentId,
              error: err.message,
            });
          }
        }

        lastKey = result.LastEvaluatedKey;
      } while (lastKey && processed < MAX_ITEMS);

      if (processed >= MAX_ITEMS) {
        this.logger.warn({
          action: 'payment.sweep_limit_reached',
          maxItems: MAX_ITEMS,
          message: 'Payment sweep reached item limit. Some payments may not have been processed.',
        });
      }

      this.logger.log({
        action: 'payment.sweep_complete',
        processed,
        expired,
        completed,
        cutoffTime: cutoff,
      });
    } catch (err: any) {
      this.logger.error({
        action: 'payment.sweep_failed',
        error: err.message,
      });
      return { processed, expired, completed, error: String(err?.message ?? err) };
    }

    return { processed, expired, completed };
  }

  /**
   * Check the gateway for the real status of a pending payment.
   * Returns the GatewayVerifyResult or null if no adapter exists or check fails.
   */
  private async checkGatewayStatus(
    client: DynamoDBDocumentClient,
    payment: PaymentEntity,
  ): Promise<GatewayVerifyResult | null> {
    if (!this.gatewayRegistry.hasAdapter(payment.gateway)) {
      return null;
    }

    try {
      // Load gateway config directly from DynamoDB via system client
      const tableName = this.dynamoDBClient.getTableName();
      const configKey = EntityKeyBuilder.gatewayConfig(payment.schoolId, payment.gateway);

      const configResult = await client.send(new GetCommand({
        TableName: tableName,
        Key: {
          tenantId: payment.tenantId,
          entityKey: configKey,
        },
      }));

      if (!configResult.Item) {
        this.logger.debug({
          action: 'payment.sweep_no_gateway_config',
          paymentId: payment.paymentId,
          gateway: payment.gateway,
          schoolId: payment.schoolId,
        });
        return null;
      }

      const row = configResult.Item as GatewayConfigEntity;
      if (!row.isEnabled) {
        return null;
      }
      let gatewayConfig;
      try {
        gatewayConfig = resolveGatewayConfig(
          row,
          row.credentialsRef
            ? await this.gatewaySecrets.getForJob(payment.tenantId, payment.schoolId, payment.gateway, row.credentialsRef)
            : {},
        );
      } catch (err) {
        throw new CredentialsUnavailableError(err);
      }

      const adapter = this.gatewayRegistry.getAdapter(payment.gateway);
      const sessionId = payment.gatewaySessionId || payment.paymentId;

      // Race against timeout to prevent sweep from hanging on slow gateways
      const verifyResult = await Promise.race([
        adapter.verifyPayment(
          { transactionId: sessionId, amount: payment.amount, callbackData: providerCallbackData(payment, {}) },
          gatewayConfig,
        ),
        new Promise<GatewayVerifyResult>((_, reject) =>
          setTimeout(() => reject(new Error('Gateway verify timeout')), GATEWAY_VERIFY_TIMEOUT_MS),
        ),
      ]);

      return verifyResult;
    } catch (err: any) {
      // #1943 — without credentials the gateway was never asked, so the payment
      // may be paid: leave it pending for the next sweep instead of expiring it.
      if (err instanceof CredentialsUnavailableError) throw err;
      this.logger.warn({
        action: 'payment.sweep_gateway_check_failed',
        paymentId: payment.paymentId,
        gateway: payment.gateway,
        error: err.message,
      });
      // Unknown: the payment stays pending and is asked about again.
      return null;
    }
  }

  /**
   * Mark a single stale pending payment as failed.
   * Uses optimistic locking via version condition to prevent concurrent overwrites.
   * Updates GSI1SK to reflect the new status for index-based queries.
   */
  private async expirePayment(
    client: DynamoDBDocumentClient,
    payment: PaymentEntity,
  ): Promise<void> {
    const now = new Date().toISOString();

    await this.dynamoDBClient.updateItem(
      client,
      payment.tenantId,
      payment.entityKey,
      'SET #status = :failed, metadata.failureReason = :reason, gsi1sk = :gsi1sk, updatedAt = :now, #v = #v + :one',
      {
        ':failed': 'failed',
        ':reason': 'Payment session expired',
        ':gsi1sk': GSIKeyBuilder.entitySort('PAYMENT', `failed#${now}`),
        ':now': now,
        ':one': 1,
        ':currentVersion': payment.version,
      },
      '#v = :currentVersion',
      { '#status': 'status', '#v': 'version' },
    );
  }
}
