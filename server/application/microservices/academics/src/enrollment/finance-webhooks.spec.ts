/**
 * CORE-3.B06 — finance billing webhooks are queued for retried delivery; with
 * no queue, or a queue that refuses the message, they are made inline instead
 * of dropped.
 */
import { Logger } from '@nestjs/common';
import type { SQSClient } from '@aws-sdk/client-sqs';
import { FinanceWebhooks, isFinanceWebhookJobMessage } from './finance-webhooks';
import type { RequestContext } from '../common/entities/base.entity';

const ctx = { tenantId: 't1', userId: 'u1', email: 'e', role: 'Principal', jwtToken: 'jwt-1' } as RequestContext;
const BODY = { tenantId: 't1', studentId: 's1', schoolId: 'sc1', enrollmentId: 'enr-1' };
const ENV = { INTERNAL_API_KEY: 'key', FINANCE_SERVICE_URL: 'https://api-b.example/finance', ACADEMICS_JOBS_QUEUE_URL: 'https://sqs.example/q' };
const NO_QUEUE = { INTERNAL_API_KEY: ENV.INTERNAL_API_KEY, FINANCE_SERVICE_URL: ENV.FINANCE_SERVICE_URL };
const flush = () => new Promise((r) => setImmediate(r));

describe('FinanceWebhooks (CORE-3.B06)', () => {
  let http: { post: jest.Mock };
  let sqs: { send: jest.Mock };
  const make = (env: Record<string, string> = ENV) => new FinanceWebhooks(http as never, env, sqs as unknown as SQSClient);

  beforeEach(() => {
    http = { post: jest.fn().mockResolvedValue({ status: 201 }) };
    sqs = { send: jest.fn().mockResolvedValue({ MessageId: 'm1' }) };
    for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  it('without the internal key nothing is sent, as before', async () => {
    await expect(make({}).send('enrollment-completed', BODY, ctx)).resolves.toBe('skipped');
    expect(http.post).not.toHaveBeenCalled();
    expect(sqs.send).not.toHaveBeenCalled();
  });

  it('queued on the jobs queue with the body and the operator context; not called inline', async () => {
    await expect(make().send('enrollment-completed', BODY, ctx)).resolves.toBe('queued');
    expect(http.post).not.toHaveBeenCalled();
    const input = sqs.send.mock.calls[0][0].input;
    expect(input.QueueUrl).toBe('https://sqs.example/q');
    expect(input.MessageAttributes.jobType.StringValue).toBe('finance_webhook');
    const msg = JSON.parse(input.MessageBody);
    expect(msg).toEqual({
      version: 1,
      jobType: 'finance_webhook',
      jobId: expect.any(String),
      webhook: 'enrollment-completed',
      tenantId: 't1',
      body: BODY,
      context: { tenantId: 't1', userId: 'u1', role: 'Principal', jwtToken: 'jwt-1' },
    });
    expect(isFinanceWebhookJobMessage(msg)).toBe(true);
  });

  it('with no queue, or a queue that refuses the message, the call is made inline with the operator\'s token', async () => {
    await expect(make(NO_QUEUE).send('enrollment-completed', BODY, ctx)).resolves.toBe('inline');
    expect(http.post).toHaveBeenCalledWith(
      'https://api-b.example/finance/internal/webhooks/enrollment-completed',
      BODY,
      { headers: { 'x-internal-api-key': 'key' } },
      { tenantId: 't1', userId: 'u1', jwtToken: 'jwt-1', userRole: 'Principal' },
    );

    sqs.send.mockRejectedValueOnce(new Error('AccessDenied'));
    await expect(make().send('enrollment-completed', BODY, ctx)).resolves.toBe('inline');
    expect(http.post).toHaveBeenCalledTimes(2);
  });

  it('a failed inline call is logged and never thrown', async () => {
    http.post.mockRejectedValue(Object.assign(new Error('Bad Gateway'), { response: { status: 502 } }));
    await expect(make(NO_QUEUE).send('student-withdrawn', BODY, ctx)).resolves.toBe('inline');
    await flush();
    expect(Logger.prototype.error).toHaveBeenCalledWith(expect.objectContaining({ action: 'finance_webhook.failed', webhook: 'student-withdrawn', statusCode: 502 }));
  });

  it('only a well-formed message for a known webhook, in its own tenant, is delivered', () => {
    const good = { version: 1, jobType: 'finance_webhook', jobId: 'j', webhook: 'student-withdrawn', tenantId: 't1', body: BODY, context: { ...ctx } };
    expect(isFinanceWebhookJobMessage(good)).toBe(true);
    expect(isFinanceWebhookJobMessage({ ...good, webhook: 'refund-everything' })).toBe(false);
    expect(isFinanceWebhookJobMessage({ ...good, context: { ...ctx, tenantId: 't2' } })).toBe(false);
    expect(isFinanceWebhookJobMessage({ ...good, body: undefined })).toBe(false);
    expect(isFinanceWebhookJobMessage(null)).toBe(false);
  });
});
