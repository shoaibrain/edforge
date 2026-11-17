import { createWorkerHandler } from './worker';
import { StudentsService } from './students/students.service';
import { IemisImportJobsService } from './students/iemis-import-jobs.service';
import { IemisImportStagingService } from './students/iemis-import-staging.service';
import { HttpClientService } from '@app/http-client';

const body = (over: Record<string, unknown> = {}) => JSON.stringify({
  version: 1, jobId: 'j1', jobType: 'iemis_import', tenantId: 'tenant-1', schoolId: 's1', stagingKey: 'tenant=tenant-1/iemis-import/j1.json', enrollInAcademicYearId: 'ay1',
  context: { tenantId: 'tenant-1', userId: 'u1', email: 'e', role: 'TenantAdmin', jwtToken: 'jwt' }, ...over,
});
const event = (b: string, id = 'm1') => ({ Records: [{ messageId: id, body: b }] }) as never;
function fakeApp(job: { status: string } | null, after: { status: string } | null = job?.status === 'queued' ? { status: 'succeeded' } : job) {
  const jobs = { get: jest.fn().mockResolvedValueOnce(job).mockResolvedValue(after) };
  const staging = { get: jest.fn().mockResolvedValue([{ a: 1 }, { a: 2 }]), delete: jest.fn().mockResolvedValue(undefined) };
  const students = { executeIemisImportAsync: jest.fn().mockResolvedValue(undefined) };
  const app = { get: jest.fn((t: unknown) => (t === IemisImportJobsService ? jobs : t === IemisImportStagingService ? staging : t === StudentsService ? students : undefined)) };
  return { app, jobs, staging, students };
}
const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() } as never;

describe('academics workerHandler (C3.11)', () => {
  it('loads the staged rows, runs the import with the message context, then deletes the staging object', async () => {
    const { app, staging, students } = fakeApp({ status: 'queued' });
    const r = await createWorkerHandler({ getApp: async () => app as never, logger })(event(body()));
    expect(r).toEqual({ batchItemFailures: [] });
    expect(staging.get).toHaveBeenCalledWith('tenant=tenant-1/iemis-import/j1.json', expect.objectContaining({ tenantId: 'tenant-1', jwtToken: 'jwt' }));
    expect(students.executeIemisImportAsync).toHaveBeenCalledWith('j1', [{ a: 1 }, { a: 2 }], 's1', expect.objectContaining({ tenantId: 'tenant-1' }), 'ay1');
    expect(staging.delete).toHaveBeenCalledWith('tenant=tenant-1/iemis-import/j1.json', expect.anything());
  });

  it('drops duplicates of a running job and finished or missing jobs without touching S3', async () => {
    for (const job of [{ status: 'running' }, { status: 'succeeded' }, null]) {
      const { app, staging, students } = fakeApp(job);
      await createWorkerHandler({ getApp: async () => app as never, logger })(event(body()));
      expect(staging.get).not.toHaveBeenCalled();
      expect(students.executeIemisImportAsync).not.toHaveBeenCalled();
    }
  });

  it('ends the invocation with an error when the job is not terminal after the import returned (its final write failed)', async () => {
    const stuck = fakeApp({ status: 'queued' }, { status: 'running' });
    await expect(createWorkerHandler({ getApp: async () => stuck.app as never, logger })(event(body()))).rejects.toThrow(/still 'running'/);
    expect(stuck.staging.delete).toHaveBeenCalled();
    const failed = fakeApp({ status: 'queued' }, { status: 'failed' });
    expect(await createWorkerHandler({ getApp: async () => failed.app as never, logger })(event(body()))).toEqual({ batchItemFailures: [] });
  });

  it('reports a malformed message and a transient failure as batch item failures (retry, then the DLQ alarm)', async () => {
    const { app } = fakeApp({ status: 'queued' });
    expect(await createWorkerHandler({ getApp: async () => app as never, logger })(event('nope', 'm9'))).toEqual({ batchItemFailures: [{ itemIdentifier: 'm9' }] });
    const throttled = fakeApp({ status: 'queued' });
    throttled.jobs.get.mockRejectedValue(new Error('Rate exceeded'));
    expect(await createWorkerHandler({ getApp: async () => throttled.app as never, logger })(event(body(), 'm10'))).toEqual({ batchItemFailures: [{ itemIdentifier: 'm10' }] });
  });
});

describe('academics workerHandler — queued finance webhooks (CORE-3.B06)', () => {
  const ORIGINAL = { ...process.env };
  const webhook = (over: Record<string, unknown> = {}) => JSON.stringify({
    version: 1, jobType: 'finance_webhook', jobId: 'w1', webhook: 'enrollment-completed', tenantId: 'tenant-1',
    body: { tenantId: 'tenant-1', studentId: 'st1', enrollmentId: 'enr-1' },
    context: { tenantId: 'tenant-1', userId: 'u1', role: 'Principal', jwtToken: 'jwt' }, ...over,
  });
  const record = (b: string, id = 'm1', receiveCount = '1') => ({ Records: [{ messageId: id, body: b, attributes: { ApproximateReceiveCount: receiveCount } }] }) as never;
  function appWith(post: jest.Mock) {
    return { get: jest.fn((t: unknown) => (t === HttpClientService ? { post } : undefined)) };
  }

  beforeEach(() => {
    process.env.INTERNAL_API_KEY = 'key';
    process.env.FINANCE_SERVICE_URL = 'https://api-b.example/finance';
  });
  afterEach(() => {
    process.env = { ...ORIGINAL };
  });

  it('makes the call with the queued body and the operator\'s token', async () => {
    const post = jest.fn().mockResolvedValue({ status: 201 });
    const r = await createWorkerHandler({ getApp: async () => appWith(post) as never, logger })(record(webhook()));
    expect(r).toEqual({ batchItemFailures: [] });
    expect(post).toHaveBeenCalledWith(
      'https://api-b.example/finance/internal/webhooks/enrollment-completed',
      { tenantId: 'tenant-1', studentId: 'st1', enrollmentId: 'enr-1' },
      { headers: { 'x-internal-api-key': 'key' } },
      { tenantId: 'tenant-1', userId: 'u1', jwtToken: 'jwt', userRole: 'Principal' },
    );
  });

  it('a failed call is a batch item failure (SQS redelivers, then the DLQ alarm); the redelivery calls again', async () => {
    const post = jest.fn().mockRejectedValueOnce(Object.assign(new Error('Service Unavailable'), { response: { status: 503 } })).mockResolvedValue({ status: 201 });
    const handler = createWorkerHandler({ getApp: async () => appWith(post) as never, logger });
    expect(await handler(record(webhook(), 'm2', '1'))).toEqual({ batchItemFailures: [{ itemIdentifier: 'm2' }] });
    expect(await handler(record(webhook(), 'm2', '2'))).toEqual({ batchItemFailures: [] });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('a malformed or foreign-tenant finance_webhook message is never called', async () => {
    const post = jest.fn();
    const handler = createWorkerHandler({ getApp: async () => appWith(post) as never, logger });
    for (const bad of [webhook({ webhook: 'refund-everything' }), webhook({ context: { tenantId: 'tenant-2', userId: 'u', role: 'r', jwtToken: 'j' } })]) {
      expect(await handler(record(bad, 'm3'))).toEqual({ batchItemFailures: [{ itemIdentifier: 'm3' }] });
    }
    expect(post).not.toHaveBeenCalled();
  });
});
