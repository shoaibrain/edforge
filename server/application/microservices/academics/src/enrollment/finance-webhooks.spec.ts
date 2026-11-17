/**
 * CORE-3.B06 — finance billing webhooks are queued for retried delivery under
 * flag `financeWebhooksQueued`, and fired inline (as before) otherwise.
 */
import { Logger } from '@nestjs/common';
import type { SQSClient } from '@aws-sdk/client-sqs';
import { FinanceWebhooks, isFinanceWebhookJobMessage } from './finance-webhooks';
import type { RequestContext } from '../common/entities/base.entity';

const ctx = { tenantId: 't1', userId: 'u1', email: 'e', role: 'Principal', jwtToken: 'jwt-1' } as RequestContext;
const BODY = { tenantId: 't1', studentId: 's1', schoolId: 'sc1', enrollmentId: 'enr-1' };
const ENV = { INTERNAL_API_KEY: 'key', FINANCE_SERVICE_URL: 'https://api-b.example/finance', ACADEMICS_JOBS_QUEUE_URL: 'https://sqs.example/q' };
const flush = () => new Promise((r) => setImmediate(r));

const withFlag = (mode?: string) => {
  if (mode === undefined) delete process.env.CORE_FLAGS_JSON;
  else process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { financeWebhooksQueued: mode } });
};

describe('FinanceWebhooks (CORE-3.B06)', () => {
  let http: { post: jest.Mock };
  let sqs: { send: jest.Mock };
  let write: jest.SpyInstance;
  const make = (env: Record<string, string> = ENV) => new FinanceWebhooks(http as never, env, sqs as unknown as SQSClient);
  const metrics = () => write.mock.calls.map(([l]) => String(l)).filter((l) => l.includes('EdForge/Core')).map((l) => JSON.parse(l));

  beforeEach(() => {
    http = { post: jest.fn().mockResolvedValue({ status: 201 }) };
    sqs = { send: jest.fn().mockResolvedValue({ MessageId: 'm1' }) };
    write = jest.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
    for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    withFlag(undefined);
  });

  it('without the internal key nothing is sent, as before', async () => {
    withFlag('enforce');
    await expect(make({}).send('enrollment-completed', BODY, ctx)).resolves.toBe('skipped');
    expect(http.post).not.toHaveBeenCalled();
    expect(sqs.send).not.toHaveBeenCalled();
  });

  it.each([undefined, 'off'])('flag %s: fired inline with the operator\'s token, never queued', async (mode) => {
    withFlag(mode);
    await expect(make().send('enrollment-completed', BODY, ctx)).resolves.toBe('inline');
    expect(sqs.send).not.toHaveBeenCalled();
    expect(http.post).toHaveBeenCalledWith(
      'https://api-b.example/finance/internal/webhooks/enrollment-completed',
      BODY,
      { headers: { 'x-internal-api-key': 'key' } },
      { tenantId: 't1', userId: 'u1', jwtToken: 'jwt-1', userRole: 'Principal' },
    );
  });

  it('a failed inline call is logged, counted only in warn, and never thrown', async () => {
    http.post.mockRejectedValue(Object.assign(new Error('Bad Gateway'), { response: { status: 502 } }));
    withFlag('off');
    await expect(make().send('student-withdrawn', BODY, ctx)).resolves.toBe('inline');
    await flush();
    expect(metrics()).toEqual([]);

    withFlag('warn');
    await expect(make().send('student-withdrawn', BODY, ctx)).resolves.toBe('inline');
    await flush();
    expect(metrics()).toEqual([expect.objectContaining({ Service: 'academics', Webhook: 'student-withdrawn', Mode: 'warn', FinanceWebhookLost: 1 })]);
  });

  it('enforce: queued on the jobs queue with the body and the operator context; not called inline', async () => {
    withFlag('enforce');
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

  it('enforce: with no queue, or a queue that refuses the message, the call is made inline instead of dropped', async () => {
    withFlag('enforce');
    const noQueue = { INTERNAL_API_KEY: ENV.INTERNAL_API_KEY, FINANCE_SERVICE_URL: ENV.FINANCE_SERVICE_URL };
    await expect(make(noQueue).send('enrollment-completed', BODY, ctx)).resolves.toBe('inline');
    expect(http.post).toHaveBeenCalledTimes(1);

    sqs.send.mockRejectedValueOnce(new Error('AccessDenied'));
    await expect(make().send('enrollment-completed', BODY, ctx)).resolves.toBe('inline');
    expect(http.post).toHaveBeenCalledTimes(2);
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
