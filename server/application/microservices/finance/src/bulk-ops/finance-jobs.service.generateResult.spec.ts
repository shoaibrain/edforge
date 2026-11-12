/**
 * `FinanceJobsService.saveGenerateResult` / `getGenerateResult`.
 *
 * A bulk-generate job's created invoice ids and skipped students live in
 * `FINANCE_JOB_RESULT` chunks off the job row: a 5,000-student job's lists
 * exceed DDB's 400 KB item limit, and `list()` reads job rows one 1 MB page
 * at a time. Pins the chunking, the reassembly order, and that a result is
 * shown whole or not at all.
 */

import { Logger } from '@nestjs/common';
import { FinanceJobsService } from './finance-jobs.service';
import { RESULT_CHUNK_SIZE, type FinanceJobEntity } from '../common/entities/finance-job.entity';
import type { BulkSkippedStudent } from '../invoices/bulk-generate-result';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const OPERATOR = '33333333-3333-4333-8333-333333333333';
const JOB_ID = '44444444-4444-4444-8444-444444444444';

const ctx = { tenantId: TENANT, userId: OPERATOR, jwtToken: 'jwt', role: 'TenantAdmin', schoolId: SCHOOL } as any;

// UUID-length ids (36 chars), the size the 400 KB bound is computed for.
const ids = (n: number, prefix: string) =>
  Array.from({ length: n }, (_, i) => `${prefix}-${i}-`.padEnd(36, '0'));
const dupes = (n: number): BulkSkippedStudent[] =>
  ids(n, 'student').map((studentId, i) => ({
    studentId,
    reason: 'duplicate',
    invoiceId: `inv-old-${i}-`.padEnd(36, '0'),
  }));

function makeJob(overrides: Partial<FinanceJobEntity> = {}): FinanceJobEntity {
  return {
    tenantId: TENANT,
    entityKey: `FINANCE_JOB#${JOB_ID}`,
    entityType: 'FINANCE_JOB',
    jobId: JOB_ID,
    schoolId: SCHOOL,
    operatorId: OPERATOR,
    jobType: 'bulk_invoice_generate',
    status: 'succeeded',
    counters: { requested: 3, succeeded: 3, failed: 0, skipped: 0 },
    outputFormat: null,
    failedStudentIds: [],
    errors: [],
    createdAt: '2026-11-11T10:00:00.000Z',
    createdBy: OPERATOR,
    updatedAt: '2026-11-11T10:00:00.000Z',
    updatedBy: OPERATOR,
    version: 3,
    ...overrides,
  };
}

describe('FinanceJobsService — bulk-generate result chunks', () => {
  let service: FinanceJobsService;
  let stored: Map<string, any>;
  let dynamoDBClient: any;

  beforeEach(() => {
    stored = new Map();
    dynamoDBClient = {
      getClient: jest.fn().mockResolvedValue({}),
      putItem: jest.fn(async (_c: unknown, item: any) => {
        stored.set(item.entityKey, item);
      }),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => stored.get(key) ?? null),
    };
    service = new FinanceJobsService(dynamoDBClient, { emit: jest.fn() } as any);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  it('a 1,000-student job fits one chunk', async () => {
    const chunks = await service.saveGenerateResult(
      { jobId: JOB_ID, schoolId: SCHOOL },
      { invoiceIds: ids(600, 'inv'), skippedStudents: dupes(400) },
      ctx,
    );

    expect(chunks).toBe(1);
    const item = stored.get(`FINANCE_JOB_RESULT#${JOB_ID}#000`);
    expect(item).toMatchObject({ entityType: 'FINANCE_JOB_RESULT', jobId: JOB_ID, schoolId: SCHOOL, chunk: 0 });
    expect(item.invoiceIds).toHaveLength(600);
    expect(item.skippedStudents).toHaveLength(400);
  });

  it('splits by the longer list at RESULT_CHUNK_SIZE and stays under the 400 KB item limit', async () => {
    const skippedStudents = dupes(2 * RESULT_CHUNK_SIZE + 500);
    const invoiceIds = ids(RESULT_CHUNK_SIZE + 1, 'inv');

    const chunks = await service.saveGenerateResult(
      { jobId: JOB_ID, schoolId: SCHOOL },
      { invoiceIds, skippedStudents },
      ctx,
    );

    expect(chunks).toBe(3);
    expect([...stored.keys()].sort()).toEqual([
      `FINANCE_JOB_RESULT#${JOB_ID}#000`,
      `FINANCE_JOB_RESULT#${JOB_ID}#001`,
      `FINANCE_JOB_RESULT#${JOB_ID}#002`,
    ]);
    for (const item of stored.values()) {
      expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThan(400 * 1024);
    }
    // Never under the job's own prefix: list() and the sweeper query
    // begins_with(entityKey, 'FINANCE_JOB#').
    for (const key of stored.keys()) expect(key.startsWith('FINANCE_JOB#')).toBe(false);
  });

  it('reads the chunks back in order, strongly consistent', async () => {
    const skippedStudents = dupes(RESULT_CHUNK_SIZE + 3);
    const invoiceIds = ids(RESULT_CHUNK_SIZE * 2 + 1, 'inv');
    const resultChunks = await service.saveGenerateResult(
      { jobId: JOB_ID, schoolId: SCHOOL },
      { invoiceIds, skippedStudents },
      ctx,
    );

    const result = await service.getGenerateResult(makeJob({ output: { resultChunks } }), ctx);

    expect(result).toEqual({ invoiceIds, skippedStudents });
    for (const call of dynamoDBClient.getItem.mock.calls) {
      expect(call[3]).toEqual({ consistentRead: true });
    }
  });

  it('a missing chunk yields no result rather than a partial list', async () => {
    await service.saveGenerateResult(
      { jobId: JOB_ID, schoolId: SCHOOL },
      { invoiceIds: ids(RESULT_CHUNK_SIZE + 1, 'inv'), skippedStudents: [] },
      ctx,
    );
    stored.delete(`FINANCE_JOB_RESULT#${JOB_ID}#001`);

    expect(await service.getGenerateResult(makeJob({ output: { resultChunks: 2 } }), ctx)).toBeUndefined();
  });

  it('a read failure yields no result instead of failing the poll', async () => {
    dynamoDBClient.getItem.mockRejectedValue(new Error('throttled'));

    expect(await service.getGenerateResult(makeJob({ output: { resultChunks: 1 } }), ctx)).toBeUndefined();
  });

  it('reads nothing for a job without a saved result, or for another job type', async () => {
    expect(await service.getGenerateResult(makeJob({ status: 'running' }), ctx)).toBeUndefined();
    expect(
      await service.getGenerateResult(
        makeJob({ jobType: 'bulk_invoice_pdf_export', output: { resultChunks: 1 } }),
        ctx,
      ),
    ).toBeUndefined();
    expect(dynamoDBClient.getItem).not.toHaveBeenCalled();
  });
});
