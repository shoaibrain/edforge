import { createWorkerHandler, productionOutboxHandlers } from './worker';
import { StudentsService } from './students/students.service';
import { IemisImportJobsService } from './students/iemis-import-jobs.service';
import { IemisImportStagingService } from './students/iemis-import-staging.service';
import { HttpClientService } from '@app/http-client';
import { DynamoDBClientService } from './common/services/dynamodb-client.service';
import { newOutboxItem } from '@app/common-utils';
import { StaffLeaveNotice } from './messaging/staff-leave-notice';
import { SystemMessagesService } from './messaging/system/system-messages.service';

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

describe('academics workerHandler — outbox (CORE-5.B00)', () => {
  function appWithOutbox(items: Array<Record<string, any>>) {
    const rows = new Map(items.map((i) => [`${i.tenantId}|${i.entityKey}`, { ...i }]));
    const system = {
      send: jest.fn(async () => ({ Items: [...rows.values()].filter((r) => r.gsi15pk) })),
    };
    const ddb = {
      getTableName: () => 't',
      getSystemClient: () => system,
      getItem: jest.fn(async (_c: unknown, t: string, k: string) => rows.get(`${t}|${k}`) ?? null),
      updateItem: jest.fn(async (_c: unknown, t: string, k: string, _e: string, v: Record<string, unknown>) => Object.assign(rows.get(`${t}|${k}`)!, v[':s'] ? { status: v[':s'] } : {})),
    };
    return { app: { get: jest.fn((t: unknown) => (t === DynamoDBClientService ? ddb : undefined)) }, rows };
  }
  const outboxBody = (over: Record<string, unknown> = {}) => JSON.stringify({ version: 1, jobType: 'outbox', tenantId: 'tenant-1', outboxKey: 'OUTBOX#o1', ...over });

  beforeEach(() => jest.spyOn(process.stdout, 'write').mockImplementation((() => true) as never));
  afterEach(() => jest.restoreAllMocks());

  it('an outbox message is delivered through the registered handler', async () => {
    const { app, rows } = appWithOutbox([newOutboxItem('tenant-1', 'K', {}, new Date(), 'o1')]);
    const handler = jest.fn().mockResolvedValue(undefined);
    const r = await createWorkerHandler({ getApp: async () => app as never, logger, outboxHandlers: () => ({ K: handler }) })(event(outboxBody()));
    expect(r).toEqual({ batchItemFailures: [] });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(rows.get('tenant-1|OUTBOX#o1')).toMatchObject({ status: 'delivered' });
  });

  it('a failed delivery is acknowledged: the outbox keeps the retry, not SQS', async () => {
    const { app } = appWithOutbox([newOutboxItem('tenant-1', 'K', {}, new Date(), 'o1')]);
    const r = await createWorkerHandler({ getApp: async () => app as never, logger, outboxHandlers: () => ({ K: jest.fn().mockRejectedValue(new Error('down')) }) })(event(outboxBody()));
    expect(r).toEqual({ batchItemFailures: [] });
  });

  it('a malformed outbox message is a batch item failure', async () => {
    const { app } = appWithOutbox([]);
    expect(await createWorkerHandler({ getApp: async () => app as never, logger })(event(outboxBody({ outboxKey: 'STUDENT#x' }), 'm7'))).toEqual({ batchItemFailures: [{ itemIdentifier: 'm7' }] });
  });

  it('the scheduled { outboxSweep: true } event delivers the due items', async () => {
    const { app, rows } = appWithOutbox([newOutboxItem('tenant-1', 'K', {}, new Date('2026-01-01T00:00:00.000Z'), 'o1')]);
    const handler = jest.fn().mockResolvedValue(undefined);
    await createWorkerHandler({ getApp: async () => app as never, logger, outboxHandlers: () => ({ K: handler }) })({ outboxSweep: true });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(rows.get('tenant-1|OUTBOX#o1')).toMatchObject({ status: 'delivered' });
  });
});

describe('academics workerHandler — production outbox handlers (CORE-5.B08, 5.B14, 11.B01)', () => {
  it('delivers PROVISION_GUARDIAN_PORTAL, GUARDIAN_UNLINKED, PORTAL_ACCESS_CHANGED, GUARDIAN_ACCESS_EXPIRY, REDERIVE_GRADE_LETTERS (ACAD-4.B06), PUBLISH_SCHEDULED_CLASSWORK (ACAD-8.B08), ABSENCE_WHATSAPP_QUEUE, NOTICE_GO_LIVE, TRANSPORT_MISSING_STEP, TRANSPORT_MISSING_CLOSED (#2434), ABSENCE_AUTO_NOTICE, INQUIRY_FOLLOW_UP (#1938), PAPER_EXPIRY_WARNING (#2388), RESIDENTIAL_ABSENT_LEADERS, RESIDENTIAL_LATE_BACK (#2439), MESSAGE_FANOUT (#1798), PUSH_HELD, PUBLISH_SCHEDULED_RESULTS (#2381) and COLLECTOR_PHOTO_CHECK (#2431), nothing else', () => {
    const app = { get: () => ({ getTableName: () => 't', getSystemClient: () => ({}) }) };
    expect(Object.keys(productionOutboxHandlers(app as never))).toEqual(['PROVISION_GUARDIAN_PORTAL', 'GUARDIAN_UNLINKED', 'PORTAL_ACCESS_CHANGED', 'GUARDIAN_ACCESS_EXPIRY', 'REDERIVE_GRADE_LETTERS', 'PUBLISH_SCHEDULED_CLASSWORK', 'ABSENCE_WHATSAPP_QUEUE', 'NOTICE_GO_LIVE', 'TRANSPORT_MISSING_STEP', 'TRANSPORT_MISSING_CLOSED', 'ABSENCE_AUTO_NOTICE', 'INQUIRY_FOLLOW_UP', 'PAPER_EXPIRY_WARNING', 'RESIDENTIAL_ABSENT_LEADERS', 'RESIDENTIAL_LATE_BACK', 'RESIDENTIAL_BACK_SAFE', 'MESSAGE_FANOUT', 'PUSH_HELD', 'PUBLISH_SCHEDULED_RESULTS', 'COLLECTOR_PHOTO_CHECK']);
  });
});

describe('academics workerHandler — messaging chunks (#1798)', () => {
  const SCHOOL = '33333333-0000-4000-8000-000000000001';
  const G = (n: number) => `guardian:44444444-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const chunkBody = (over: Record<string, unknown> = {}) => JSON.stringify({
    version: 1, jobType: 'messaging_chunk', tenantId: 'tenant-1', schoolId: SCHOOL, sendRef: 'send:s1', chunk: 0, recipients: [G(1), G(2)], channels: ['push'], ...over,
  });
  function appWithTable(fail?: Error) {
    const marks = new Set<string>();
    const system = {
      send: jest.fn(async (cmd: { input?: Record<string, any>; params?: Record<string, any> }) => {
        if (fail) throw fail;
        const i = (cmd.input ?? cmd.params)!;
        const key = i.Item?.entityKey;
        if (key && i.ConditionExpression) {
          if (marks.has(key)) throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
          marks.add(key);
        }
        return {};
      }),
    };
    const ddb = { getTableName: () => 't', getSystemClient: () => system, query: async () => ({ items: [] }) };
    return { app: { get: jest.fn((t: unknown) => (t === DynamoDBClientService ? ddb : undefined)) }, marks };
  }

  beforeEach(() => jest.spyOn(process.stdout, 'write').mockImplementation((() => true) as never));
  afterEach(() => jest.restoreAllMocks());

  it('delivers a chunk through the channel adapters, and a redelivery reaches nobody twice', async () => {
    const { app, marks } = appWithTable();
    const deliver = jest.fn().mockResolvedValue({ status: 'sent' });
    const handler = createWorkerHandler({ getApp: async () => app as never, logger, channelAdapters: () => ({ push: { channel: 'push', deliver } }) });
    expect(await handler(event(chunkBody()))).toEqual({ batchItemFailures: [] });
    expect(await handler(event(chunkBody()))).toEqual({ batchItemFailures: [] });
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(marks.size).toBe(2);
  });

  it('a malformed chunk, or a marker write that fails, is a batch item failure (SQS redelivers, then the DLQ alarm)', async () => {
    const { app } = appWithTable();
    const handler = createWorkerHandler({ getApp: async () => app as never, logger });
    expect(await handler(event(chunkBody({ recipients: ['someone'] }), 'm8'))).toEqual({ batchItemFailures: [{ itemIdentifier: 'm8' }] });
    expect(await handler(event(chunkBody({ recipients: Array.from({ length: 26 }, (_, i) => G(i)) }), 'm9'))).toEqual({ batchItemFailures: [{ itemIdentifier: 'm9' }] });
    const down = appWithTable(new Error('throttled'));
    expect(await createWorkerHandler({ getApp: async () => down.app as never, logger })(event(chunkBody(), 'm10'))).toEqual({ batchItemFailures: [{ itemIdentifier: 'm10' }] });
  });
});

describe('academics workerHandler — staff leave decision', () => {
  it('hands identity StaffLeaveDecided to the leave notice', async () => {
    const handle = jest.spyOn(StaffLeaveNotice.prototype, 'handle').mockResolvedValue('queued');
    const app = { get: jest.fn() };
    const decided = { source: 'edforge.identity-service', 'detail-type': 'StaffLeaveDecided', detail: {} };
    expect(await createWorkerHandler({ getApp: async () => app as never, logger })(decided as never)).toEqual({ batchItemFailures: [] });
    expect(app.get).toHaveBeenCalledWith(SystemMessagesService, { strict: false });
    expect(handle).toHaveBeenCalledWith(decided);
    handle.mockRestore();
  });
});
