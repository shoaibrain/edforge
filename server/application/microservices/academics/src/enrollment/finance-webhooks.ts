import { Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import type { HttpClientService } from '@app/http-client';
import { flag, recordCoreMetric } from '@app/common-utils';
import type { RequestContext } from '../common/entities/base.entity';
import { ACADEMICS_JOBS_QUEUE_URL_ENV } from '../students/academics-jobs-dispatcher.service';

/**
 * Platform Core 3.B06 — the finance billing webhooks academics sends on
 * enrollment and withdrawal used to be fire-and-forget: a call that failed, or
 * that a Lambda froze after the response, was a lost bill (GP-03 class).
 *
 * Flag `financeWebhooksQueued` (academics):
 * - `off` — fired inline, as before;
 * - `warn` — fired inline, and a failed call is counted as `FinanceWebhookLost`;
 * - `enforce` — put on the academics jobs queue; the worker delivers it and a
 *   failed delivery is redelivered (maxReceiveCount 3, then the jobs DLQ alarm).
 *   Finance bills once per `enrollmentId`, so a redelivery cannot double-bill.
 *
 * The message carries the operator's JWT, as the IEMIS job message does, so
 * finance still authenticates the call by it (3.B10). Redeliveries are bounded
 * by that token's life; 5.B00/5.B01 replace it with a signed job context.
 */
export const FINANCE_WEBHOOKS_FLAG = 'financeWebhooksQueued';
export const FINANCE_WEBHOOKS = ['enrollment-completed', 'student-withdrawn'] as const;
export type FinanceWebhook = (typeof FINANCE_WEBHOOKS)[number];

export interface FinanceWebhookJobMessage {
  version: 1;
  jobType: 'finance_webhook';
  jobId: string;
  webhook: FinanceWebhook;
  tenantId: string;
  body: Record<string, unknown>;
  context: Pick<RequestContext, 'tenantId' | 'userId' | 'role' | 'jwtToken'>;
}

export class FinanceWebhooks {
  private readonly logger = new Logger(FinanceWebhooks.name);

  constructor(
    private readonly http: HttpClientService,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private sqs?: SQSClient,
  ) {}

  /**
   * Hands the call off and never throws. A queue that is missing or refuses the
   * message falls back to the inline call, so the flag never drops a bill.
   */
  async send(
    webhook: FinanceWebhook,
    body: Record<string, unknown>,
    context: RequestContext,
    logFields: Record<string, unknown> = {},
  ): Promise<'queued' | 'inline' | 'skipped'> {
    if (!this.env.INTERNAL_API_KEY) return 'skipped';
    const mode = await flag('academics', FINANCE_WEBHOOKS_FLAG);
    if (mode === 'enforce') {
      const queueUrl = this.env[ACADEMICS_JOBS_QUEUE_URL_ENV];
      if (queueUrl) {
        try {
          const jobId = await this.enqueue(queueUrl, webhook, body, context);
          this.logger.log({ action: 'finance_webhook.queued', webhook, jobId, ...logFields });
          return 'queued';
        } catch (err: unknown) {
          this.logger.error({ action: 'finance_webhook.enqueue_failed', webhook, message: err instanceof Error ? err.message : String(err), ...logFields });
        }
      } else {
        this.logger.warn({ action: 'finance_webhook.no_queue', webhook, ...logFields });
      }
    }
    this.post(webhook, body, context).catch((err) => {
      this.logger.error({
        action: 'finance_webhook.failed',
        webhook,
        statusCode: err.response?.status,
        responseBody: JSON.stringify(err.response?.data || {}),
        message: err.message,
        ...logFields,
      });
      if (mode === 'warn') recordCoreMetric('FinanceWebhookLost', { Service: 'academics', Webhook: webhook, Mode: mode });
    });
    return 'inline';
  }

  /** One delivery attempt. Throws on failure; for a queued call the redelivery is the retry. */
  post(
    webhook: FinanceWebhook,
    body: Record<string, unknown>,
    context: Pick<RequestContext, 'tenantId' | 'userId' | 'role' | 'jwtToken'>,
  ): Promise<unknown> {
    const financeUrl = this.env.FINANCE_SERVICE_URL || 'http://finance-api.default.sc:3010';
    return this.http.post(
      `${financeUrl}/internal/webhooks/${webhook}`,
      body,
      { headers: { 'x-internal-api-key': this.env.INTERNAL_API_KEY || '' } },
      { tenantId: context.tenantId, userId: context.userId, jwtToken: context.jwtToken, userRole: context.role },
    );
  }

  private async enqueue(
    queueUrl: string,
    webhook: FinanceWebhook,
    body: Record<string, unknown>,
    context: RequestContext,
  ): Promise<string> {
    const message: FinanceWebhookJobMessage = {
      version: 1,
      jobType: 'finance_webhook',
      jobId: randomUUID(),
      webhook,
      tenantId: context.tenantId,
      body,
      context: { tenantId: context.tenantId, userId: context.userId, role: context.role, jwtToken: context.jwtToken },
    };
    this.sqs ??= new SQSClient({});
    await this.sqs.send(new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: JSON.stringify(message),
      MessageAttributes: {
        jobType: { DataType: 'String', StringValue: 'finance_webhook' },
        tenantId: { DataType: 'String', StringValue: context.tenantId },
      },
    }));
    return message.jobId;
  }
}

export function isFinanceWebhookJobMessage(msg: unknown): msg is FinanceWebhookJobMessage {
  const m = msg as Partial<FinanceWebhookJobMessage> | null;
  return !!m && m.version === 1 && m.jobType === 'finance_webhook' && typeof m.jobId === 'string'
    && FINANCE_WEBHOOKS.includes(m.webhook as FinanceWebhook) && typeof m.tenantId === 'string' && !!m.tenantId
    && !!m.body && typeof m.body === 'object' && !!m.context && m.context.tenantId === m.tenantId;
}
