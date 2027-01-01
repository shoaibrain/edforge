/**
 * BulkInvoiceGenerateWorker — Sprint E.4 unit tests.
 *
 * Pinned worker behaviors (regressions here either break the 90s
 * acceptance gate or corrupt the per-student counter trail):
 *
 *   1. Happy path: 10 students all succeed. Sequence reserved ONCE
 *      (incrementSequenceBy called with n=10), schoolName + currency
 *      fetched ONCE each (audit HIGH #3 cache), per-student generate
 *      called 10× with pre-allocated invoice numbers in [start, start+10).
 *      markRunning + markCompleted called in order. Audit emits
 *      `finance.bulk_generate.started` + `finance.bulk_generate.succeeded`.
 *
 *   2. Worker-level catastrophe: incrementSequenceBy throws →
 *      markFailed + audit `finance.bulk_generate.failed`. No
 *      per-student work attempted.
 *
 *   3. Per-student failure isolation: 1 of 5 generate calls throws →
 *      appendFailedStudent recorded for that student; remaining 4 succeed;
 *      job ends in `markCompleted` (not markFailed). incrementCounter
 *      'succeeded' fired 4× for the survivors. No rethrow leaks past
 *      the worker.
 *
 *   4. DRAFT-only invariant (operator decision 1): generateForBulkWorker
 *      called WITHOUT `autoIssue:true`. The pre-allocated invoice number
 *      is passed in; the worker NEVER calls invoicesService.issue.
 *
 *   5. Per-school lock held + released. Two concurrent run() invocations
 *      for the SAME schoolId serialize; the second's markRunning fires
 *      after the first's markCompleted. release() is called even when
 *      the worker throws (try/finally).
 *
 *   6. Duplicate detection: resolveBulkStudent → a duplicate bumps `skipped`
 *      counter; generateForBulkWorker NOT called for that student. The
 *      harness composes it from `resolveApplicableFeeIds` + `findBulkDuplicate`
 *      the way InvoicesService does, so each case can stub one step.
 *
 *   7. SchoolName fallback: if identityClient.getSchoolName throws,
 *      worker uses schoolId as the cached schoolName and STILL proceeds
 *      (no per-student fallout from a single identity blip).
 *
 *   8. appendFailedStudent failure does NOT brick the loop: if the
 *      per-student error recorder itself throws (CCFE on stale version),
 *      worker logs + continues to the next student.
 *
 * Test harness: handwritten jest.fn collaborators (mirror of
 * invoices.service.bulk-phase1.spec.ts). No Nest DI bootstrap.
 */

import { ConflictException, Logger, ServiceUnavailableException, NotFoundException } from '@nestjs/common';
import { BulkInvoiceGenerateWorker } from './bulk-invoice-generate.worker';
import { PerSchoolLock } from '../util/per-school-lock';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const SCHOOL_B = '99999999-9999-4999-8999-999999999999';
const OPERATOR = '33333333-3333-4333-8333-333333333333';
const JOB_ID = '44444444-4444-4444-8444-444444444444';
const JOB_ID_B = '55555555-5555-4555-8555-555555555555';

function ctx(overrides: Partial<any> = {}): any {
  return {
    tenantId: TENANT,
    userId: OPERATOR,
    role: 'TenantAdmin',
    jwtToken: 'jwt',
    schoolId: SCHOOL,
    ...overrides,
  };
}

const EXISTING_INVOICE = { invoiceId: 'inv-existing', invoiceNumber: 'INV-XYZ-2606-0001' };

function studentIds(n: number, prefix = 'student'): string[] {
  return Array.from({ length: n }, (_, i) => `${prefix}-${i}`);
}

interface MockCollaborators {
  jobsService: {
    markRunning: jest.Mock;
    markCompleted: jest.Mock;
    markFailed: jest.Mock;
    appendFailedStudent: jest.Mock;
    incrementCounter: jest.Mock;
    saveGenerateResult: jest.Mock;
  };
  invoicesService: {
    findBulkDuplicate: jest.Mock;
    generateForBulkWorker: jest.Mock;
    issue: jest.Mock;
    // #477 — per-student grade narrowing.
    resolveApplicableFeeIds: jest.Mock;
    seedStudentGradeMemo: jest.Mock;
    seedEnrollmentTypeMemo: jest.Mock;
    seedFeeAssignmentMemo: jest.Mock;
    stayPeriodFor: jest.Mock;
    resolveBulkStudent: jest.Mock;
    isZeroTotalBatch: jest.Mock;
  };
  sequenceService: {
    incrementSequenceBy: jest.Mock;
    getInvoiceSequenceType: jest.Mock;
    formatInvoiceNumber: jest.Mock;
    currentYYMM: jest.Mock;
  };
  identityClient: {
    getTenantTimezone?: jest.Mock;
    getSchoolName: jest.Mock;
  };
  feeStructuresService: {
    getFeeFamilies: jest.Mock;
    getByIds: jest.Mock;
  };
  tenantSettings: {
    getCurrency: jest.Mock;
  };
  auditService: {
    emit: jest.Mock;
  };
  dynamoDBClient: {
    getClient: jest.Mock;
  };
  perSchoolLock: PerSchoolLock;
  metricsService: {
    put: jest.Mock;
  };
}

function makeWorker(overrides: Partial<{
  jobsService: Partial<MockCollaborators['jobsService']>;
  invoicesService: Partial<MockCollaborators['invoicesService']>;
  sequenceService: Partial<MockCollaborators['sequenceService']>;
  identityClient: Partial<MockCollaborators['identityClient']>;
  feeStructuresService: Partial<MockCollaborators['feeStructuresService']>;
  tenantSettings: Partial<MockCollaborators['tenantSettings']>;
  auditService: Partial<MockCollaborators['auditService']>;
  dynamoDBClient: Partial<MockCollaborators['dynamoDBClient']>;
  perSchoolLock: PerSchoolLock;
  metricsService: Partial<MockCollaborators['metricsService']>;
}> = {}): { worker: BulkInvoiceGenerateWorker; mocks: MockCollaborators } {
  const jobsService = {
    markRunning: jest.fn().mockResolvedValue(undefined),
    markCompleted: jest.fn().mockResolvedValue(undefined),
    markFailed: jest.fn().mockResolvedValue(undefined),
    appendFailedStudent: jest.fn().mockResolvedValue(undefined),
    incrementCounter: jest.fn().mockResolvedValue(undefined),
    saveGenerateResult: jest.fn().mockResolvedValue(1),
    ...overrides.jobsService,
  };
  const invoicesService: MockCollaborators['invoicesService'] = {
    findBulkDuplicate: jest.fn().mockResolvedValue(null),
    generateForBulkWorker: jest.fn().mockResolvedValue({}),
    issue: jest.fn(),
    // #477 — the worker narrows the fee set per student before generating.
    // Default is a pass-through (every requested fee applies to every
    // student), which is the pre-#477 shape these Sprint E.4 cases assert.
    resolveApplicableFeeIds: jest.fn(
      async (_schoolId: string, _studentId: string, feeStructures: Array<{ feeStructureId: string }>) =>
        feeStructures.map(f => f.feeStructureId),
    ),
    seedStudentGradeMemo: jest.fn().mockResolvedValue(undefined),
    seedEnrollmentTypeMemo: jest.fn().mockResolvedValue(undefined),
    seedFeeAssignmentMemo: jest.fn().mockResolvedValue(new Map()),
    stayPeriodFor: jest.fn().mockResolvedValue(undefined),
    // The service's test at list prices (no fee here has a price schedule).
    isZeroTotalBatch: jest.fn(
      async (_s: string, fees: Array<{ amount?: number }>, dto: { customLineItems?: Array<{ amount: number }> }) =>
        [...fees, ...(dto.customLineItems ?? [])].reduce((sum, x) => sum + (Number(x.amount) || 0), 0) === 0,
    ),
    // Same composition as InvoicesService.resolveBulkStudent.
    resolveBulkStudent: jest.fn(
      async (
        schoolId: string,
        studentId: string,
        feeStructures: Array<{ feeStructureId: string }>,
        families: unknown,
        dto: unknown,
        context: unknown,
        gradeMemo: unknown,
        enrollmentMemo: unknown,
      ) => {
        const ids = await invoicesService.resolveApplicableFeeIds(
          schoolId, studentId, feeStructures, context, gradeMemo, enrollmentMemo,
        );
        if (ids === null) return { status: 'no_applicable_fees' };
        const applicable = feeStructures.filter(f => ids.includes(f.feeStructureId));
        const duplicate = await invoicesService.findBulkDuplicate(schoolId, studentId, applicable, dto, context, families);
        if (duplicate) return { status: 'duplicate', ...duplicate };
        return { status: 'billable', applicableFeeIds: ids };
      },
    ),
    ...overrides.invoicesService,
  } as MockCollaborators['invoicesService'];
  const sequenceService = {
    incrementSequenceBy: jest.fn().mockResolvedValue({ startValue: 1000, endValue: 1010 }),
    getInvoiceSequenceType: jest.fn().mockReturnValue('INVOICE#2606'),
    formatInvoiceNumber: jest.fn((schoolId: string, n: number) => `INV-XYZ-2606-${String(n).padStart(4, '0')}`),
    currentYYMM: jest.fn().mockReturnValue('2606'),
    ...overrides.sequenceService,
  };
  const identityClient = {
    getSchoolName: jest.fn().mockResolvedValue('Test School'),
    ...overrides.identityClient,
  };
  const feeStructuresService = {
    getFeeFamilies: jest.fn().mockResolvedValue(new Map()),
    getByIds: jest.fn().mockResolvedValue([{ feeStructureId: 'fs-1' }]),
    ...overrides.feeStructuresService,
  };
  const tenantSettings = {
    getCurrency: jest.fn().mockResolvedValue('NPR'),
    ...overrides.tenantSettings,
  };
  const auditService = {
    emit: jest.fn().mockResolvedValue(undefined),
    ...overrides.auditService,
  };
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    ...overrides.dynamoDBClient,
  };
  const perSchoolLock = overrides.perSchoolLock ?? new PerSchoolLock();

  // Issues #344 + #345 — FinanceMetricsService is optional on the
  // worker constructor (`private readonly metrics?:`) so the existing
  // harness keeps working. We always inject a mock here so the per-
  // stage emission cases below can assert on it; cases that don't
  // care just ignore the mock.
  const metricsService = { put: jest.fn() };

  const worker = new BulkInvoiceGenerateWorker(
    jobsService as any,
    invoicesService as any,
    sequenceService as any,
    identityClient as any,
    feeStructuresService as any,
    tenantSettings as any,
    dynamoDBClient as any,
    perSchoolLock,
    metricsService as any,
  );

  return {
    worker,
    mocks: {
      jobsService,
      invoicesService,
      sequenceService,
      identityClient,
      feeStructuresService,
      tenantSettings,
      auditService,
      dynamoDBClient,
      perSchoolLock,
      metricsService,
    },
  };
}

describe('BulkInvoiceGenerateWorker — Sprint E.4', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  // ────────────────────────────────────────────────────────────────────
  // 1. Happy path
  // ────────────────────────────────────────────────────────────────────
  it('happy path: 10 students all succeed; sequence reserved ONCE; schoolName + currency fetched ONCE each', async () => {
    const { worker, mocks } = makeWorker({
      sequenceService: {
        incrementSequenceBy: jest.fn().mockResolvedValue({ startValue: 100, endValue: 110 }),
      },
    });
    const ids = studentIds(10);

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: ids,
        feeStructureIds: ['fs-1', 'fs-2'],
        academicYear: '2026-2027',
        dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    // Lifecycle: markRunning then markCompleted, no markFailed.
    expect(mocks.jobsService.markRunning).toHaveBeenCalledTimes(1);
    expect(mocks.jobsService.markCompleted).toHaveBeenCalledTimes(1);
    expect(mocks.jobsService.markFailed).not.toHaveBeenCalled();

    // Sequence reservation: ONE call, n=10 (audit BLOCKER #1).
    expect(mocks.sequenceService.incrementSequenceBy).toHaveBeenCalledTimes(1);
    expect(mocks.sequenceService.incrementSequenceBy).toHaveBeenCalledWith(
      expect.anything(), // client
      TENANT,
      SCHOOL,
      'INVOICE#2606',
      10,
    );

    // School-level metadata fetched ONCE each (audit HIGH #3).
    expect(mocks.identityClient.getSchoolName).toHaveBeenCalledTimes(1);
    expect(mocks.tenantSettings.getCurrency).toHaveBeenCalledTimes(1);

    // Per-student generate: 10 calls, no duplicates, each with the right
    // pre-allocated invoice number.
    expect(mocks.invoicesService.generateForBulkWorker).toHaveBeenCalledTimes(10);
    const calls = mocks.invoicesService.generateForBulkWorker.mock.calls;
    const seenStudentIds = new Set<string>();
    const seenInvoiceNumbers = new Set<string>();
    for (const [schoolArg, dtoArg] of calls) {
      expect(schoolArg).toBe(SCHOOL);
      expect(dtoArg.cachedSchoolName).toBe('Test School');
      expect(dtoArg.cachedCurrency).toBe('NPR');
      expect(dtoArg).not.toHaveProperty('autoIssue', true);
      seenStudentIds.add(dtoArg.studentId);
      seenInvoiceNumbers.add(dtoArg.preAllocatedInvoiceNumber);
    }
    expect(seenStudentIds.size).toBe(10);
    expect(seenInvoiceNumbers.size).toBe(10); // distinct per student

    // Counters: 10 increments to 'succeeded'.
    const succeededCalls = mocks.jobsService.incrementCounter.mock.calls.filter(
      (c: any) => c[1] === 'succeeded',
    );
    expect(succeededCalls).toHaveLength(10);

    // PR #341 F5: lifecycle audit emits moved into FinanceJobsService.
    // The worker no longer emits `bulk_generate.{started,succeeded,failed}`
    // directly — markRunning/markCompleted/markFailed do it via emitAudit
    // (covered by finance-jobs.service.spec.ts). The worker's contract is
    // therefore the lifecycle call ordering, asserted above.
    expect(mocks.auditService.emit).not.toHaveBeenCalled();

    // Worker NEVER issued (DRAFT-only invariant — operator decision 1).
    expect(mocks.invoicesService.issue).not.toHaveBeenCalled();
  });

  // ────────────────────────────────────────────────────────────────────
  // 2. Worker-level catastrophe
  // ────────────────────────────────────────────────────────────────────
  it('reads the month once and formats every number under it, even if the month changes mid-job (FIN-2.17)', async () => {
    const months = ['2611', '2612', '2612'];
    const { worker, mocks } = makeWorker({
      sequenceService: {
        incrementSequenceBy: jest.fn().mockResolvedValue({ startValue: 1, endValue: 4 }),
        currentYYMM: jest.fn(() => months.shift()),
        getInvoiceSequenceType: jest.fn((m: string) => `INVOICE#${m}`),
        formatInvoiceNumber: jest.fn((_s: string, n: number, _p: string | undefined, m: string) => `INV-XYZ-${m}-${n}`),
      },
    });

    await worker.run(
      JOB_ID,
      { schoolId: SCHOOL, resolvedStudentIds: studentIds(3), feeStructureIds: ['fs-1'], academicYear: '2026-2027', dueDate: '2026-08-15' } as any,
      ctx(),
    );

    expect(mocks.sequenceService.currentYYMM).toHaveBeenCalledTimes(1);
    expect(mocks.sequenceService.incrementSequenceBy).toHaveBeenCalledWith(expect.anything(), TENANT, SCHOOL, 'INVOICE#2611', 3);
    for (const call of mocks.sequenceService.formatInvoiceNumber.mock.calls) expect(call[3]).toBe('2611');
  });

  it('reserves under the school\'s month, not the UTC month', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-31T18:45:00Z'), advanceTimers: true });
    const { worker, mocks } = makeWorker({
      identityClient: { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') },
    });

    await worker.run(
      JOB_ID,
      { schoolId: SCHOOL, resolvedStudentIds: studentIds(3), feeStructureIds: ['fs-1'], academicYear: '2026-2027', dueDate: '2027-01-15' } as any,
      ctx(),
    );
    jest.useRealTimers();

    expect(mocks.sequenceService.currentYYMM).toHaveBeenCalledWith('2027-01-01');
  });

  it('worker-level catastrophe (sequence reservation fails) → markFailed + audit failed; no per-student work', async () => {
    const { worker, mocks } = makeWorker({
      sequenceService: {
        incrementSequenceBy: jest.fn().mockRejectedValue(
          new Error('incrementSequenceBy: gave up after 4 attempts'),
        ),
      },
    });

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: studentIds(5),
        feeStructureIds: ['fs-1'],
        academicYear: '2026-2027',
        dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    expect(mocks.jobsService.markRunning).toHaveBeenCalledTimes(1);
    expect(mocks.jobsService.markCompleted).not.toHaveBeenCalled();
    expect(mocks.jobsService.markFailed).toHaveBeenCalledTimes(1);
    expect(mocks.jobsService.markFailed.mock.calls[0][1]).toMatch(/gave up after 4 attempts/);

    expect(mocks.invoicesService.generateForBulkWorker).not.toHaveBeenCalled();

    // PR #341 F5: audit emits live on FinanceJobsService (covered by its
    // spec). The worker no longer emits directly — assert that.
    expect(mocks.auditService.emit).not.toHaveBeenCalled();
  });

  it('worker-level catastrophe (no fee structures match) → markFailed', async () => {
    const { worker, mocks } = makeWorker({
      feeStructuresService: { getFeeFamilies: jest.fn().mockResolvedValue(new Map()), getByIds: jest.fn().mockResolvedValue([]) },
    });

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: studentIds(3),
        feeStructureIds: ['fs-1'],
        academicYear: '2026-2027',
        dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    expect(mocks.jobsService.markFailed).toHaveBeenCalledTimes(1);
    expect(mocks.jobsService.markFailed.mock.calls[0][1]).toMatch(/No valid fee structures/);
    expect(mocks.invoicesService.generateForBulkWorker).not.toHaveBeenCalled();
  });

  it('a charge-only run has no fee to load and still bills every student', async () => {
    const { worker, mocks } = makeWorker({
      feeStructuresService: { getFeeFamilies: jest.fn().mockResolvedValue(new Map()), getByIds: jest.fn().mockResolvedValue([]) },
    });

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: studentIds(3),
        feeStructureIds: [],
        customLineItems: [{ name: 'School picnic', amount: 500, feeType: 'miscellaneous' }],
        academicYear: '2026-2027',
        billingPeriod: '2026-08',
        dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    expect(mocks.jobsService.markFailed).not.toHaveBeenCalled();
    expect(mocks.invoicesService.generateForBulkWorker).toHaveBeenCalledTimes(3);
  });

  // ────────────────────────────────────────────────────────────────────
  // 3. Per-student failure isolation
  // ────────────────────────────────────────────────────────────────────
  it('per-student failure isolation: 1 of 5 throws → appendFailedStudent for failed; markCompleted (not markFailed)', async () => {
    const failingId = 'student-2';
    const { worker, mocks } = makeWorker({
      invoicesService: {
        findBulkDuplicate: jest.fn().mockResolvedValue(null),
        generateForBulkWorker: jest.fn((schoolId, dto) => {
          if (dto.studentId === failingId) {
            return Promise.reject(new Error('synthetic-fail-on-student-2'));
          }
          return Promise.resolve({});
        }),
        issue: jest.fn(),
      },
    });

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: studentIds(5),
        feeStructureIds: ['fs-1'],
        academicYear: '2026-2027',
        dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    expect(mocks.jobsService.markCompleted).toHaveBeenCalledTimes(1);
    expect(mocks.jobsService.markFailed).not.toHaveBeenCalled();

    // The failing student should have been recorded exactly once.
    expect(mocks.jobsService.appendFailedStudent).toHaveBeenCalledTimes(1);
    expect(mocks.jobsService.appendFailedStudent.mock.calls[0][1]).toBe(failingId);
    expect(mocks.jobsService.appendFailedStudent.mock.calls[0][2]).toMatch(
      /synthetic-fail-on-student-2/,
    );

    // 4 succeeded counter bumps for the survivors.
    const succeededCalls = mocks.jobsService.incrementCounter.mock.calls.filter(
      (c: any) => c[1] === 'succeeded',
    );
    expect(succeededCalls).toHaveLength(4);
  });

  // ────────────────────────────────────────────────────────────────────
  // 6. Duplicate detection skips
  // ────────────────────────────────────────────────────────────────────
  it('duplicate detection: skipped students bump the `skipped` counter; generateForBulkWorker NOT called for them', async () => {
    const dupId = 'student-1';
    const { worker, mocks } = makeWorker({
      invoicesService: {
        findBulkDuplicate: jest.fn((_schoolId: string, studentId: string) =>
          Promise.resolve(studentId === dupId ? EXISTING_INVOICE : null),
        ),
        generateForBulkWorker: jest.fn().mockResolvedValue({}),
        issue: jest.fn(),
      },
    });

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: studentIds(4),
        feeStructureIds: ['fs-1'],
        academicYear: '2026-2027',
        billingPeriod: '2026-07',
        dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    const generateCalls = mocks.invoicesService.generateForBulkWorker.mock.calls;
    const generatedIds = generateCalls.map((c: any) => c[1].studentId);
    expect(generatedIds).not.toContain(dupId);
    expect(generatedIds).toHaveLength(3);

    const skippedCalls = mocks.jobsService.incrementCounter.mock.calls.filter(
      (c: any) => c[1] === 'skipped',
    );
    expect(skippedCalls).toHaveLength(1);
  });

  // #477 — the async worker is the path any real cohort run takes (the
  // sync fork is capped at BULK_SYNC_THRESHOLD, default 25), and it had no
  // grade check at all. A student whose grade excludes every requested fee
  // is a skip, recorded exactly like a duplicate; a student for whom only
  // some apply is billed the narrowed set, never the full catalog.
  it('grade applicability: bills the narrowed fee set and skips students nothing applies to', async () => {
    const noneApplyId = 'student-1';
    const { worker, mocks } = makeWorker({
      feeStructuresService: {
        getFeeFamilies: jest.fn().mockResolvedValue(new Map()),
        getByIds: jest
          .fn()
          .mockResolvedValue([{ feeStructureId: 'fs-g2' }, { feeStructureId: 'fs-g3' }]),
      },
      invoicesService: {
        resolveApplicableFeeIds: jest.fn(
          async (
            _schoolId: string,
            studentId: string,
            feeStructures: Array<{ feeStructureId: string }>,
          ) => (studentId === noneApplyId ? null : [feeStructures[0].feeStructureId]),
        ),
      },
    });

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: studentIds(4),
        feeStructureIds: ['fs-g2', 'fs-g3'],
        academicYear: '2026-2027',
        billingPeriod: '2026-07',
        dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    const generateCalls = mocks.invoicesService.generateForBulkWorker.mock.calls;
    const generatedIds = generateCalls.map((c: any) => c[1].studentId);
    expect(generatedIds).not.toContain(noneApplyId);
    expect(generatedIds).toHaveLength(3);

    // Each generated student got only the applicable subset, not both fees.
    for (const call of generateCalls) {
      expect(call[1].feeStructureIds).toEqual(['fs-g2']);
    }

    const skippedCalls = mocks.jobsService.incrementCounter.mock.calls.filter(
      (c: any) => c[1] === 'skipped',
    );
    expect(skippedCalls).toHaveLength(1);
  });

  // ────────────────────────────────────────────────────────────────────
  // 5. Per-school lock release on success + failure
  // ────────────────────────────────────────────────────────────────────
  it('per-school lock: serializes two concurrent runs on the same schoolId', async () => {
    const sharedLock = new PerSchoolLock();
    const events: string[] = [];

    // First worker — succeeds, slow markRunning to give second a chance to queue.
    const first = makeWorker({
      perSchoolLock: sharedLock,
      jobsService: {
        markRunning: jest.fn(async () => {
          events.push('A:markRunning');
          await new Promise((r) => setImmediate(r));
        }),
        markCompleted: jest.fn(async () => {
          events.push('A:markCompleted');
        }),
        markFailed: jest.fn(),
        appendFailedStudent: jest.fn(),
        incrementCounter: jest.fn(),
      },
    });
    const second = makeWorker({
      perSchoolLock: sharedLock,
      jobsService: {
        markRunning: jest.fn(async () => {
          events.push('B:markRunning');
        }),
        markCompleted: jest.fn(async () => {
          events.push('B:markCompleted');
        }),
        markFailed: jest.fn(),
        appendFailedStudent: jest.fn(),
        incrementCounter: jest.fn(),
      },
    });

    const inputA = {
      schoolId: SCHOOL,
      resolvedStudentIds: studentIds(2, 'a'),
      feeStructureIds: ['fs-1'],
      academicYear: '2026-2027',
      dueDate: '2026-08-15',
    } as any;
    const inputB = {
      schoolId: SCHOOL, // SAME school → must serialize
      resolvedStudentIds: studentIds(2, 'b'),
      feeStructureIds: ['fs-1'],
      academicYear: '2026-2027',
      dueDate: '2026-08-15',
    } as any;

    await Promise.all([
      first.worker.run(JOB_ID, inputA, ctx()),
      second.worker.run(JOB_ID_B, inputB, ctx()),
    ]);

    // B's markRunning MUST come strictly after A's markCompleted because
    // the lock is held for the whole run.
    const aDone = events.indexOf('A:markCompleted');
    const bStart = events.indexOf('B:markRunning');
    expect(aDone).toBeGreaterThanOrEqual(0);
    expect(bStart).toBeGreaterThan(aDone);

    // Lock fully released after both runs.
    expect(sharedLock.size()).toBe(0);
  });

  it('per-school lock: two runs for DIFFERENT schoolIds do NOT block each other', async () => {
    const sharedLock = new PerSchoolLock();
    const events: string[] = [];

    const first = makeWorker({
      perSchoolLock: sharedLock,
      jobsService: {
        markRunning: jest.fn(async () => {
          events.push('A:markRunning');
          // Park here so we can prove B continues independently.
          await new Promise((r) => setTimeout(r, 30));
        }),
        markCompleted: jest.fn(async () => { events.push('A:markCompleted'); }),
        markFailed: jest.fn(),
        appendFailedStudent: jest.fn(),
        incrementCounter: jest.fn(),
      },
    });
    const second = makeWorker({
      perSchoolLock: sharedLock,
      jobsService: {
        markRunning: jest.fn(async () => { events.push('B:markRunning'); }),
        markCompleted: jest.fn(async () => { events.push('B:markCompleted'); }),
        markFailed: jest.fn(),
        appendFailedStudent: jest.fn(),
        incrementCounter: jest.fn(),
      },
    });

    const inputA = {
      schoolId: SCHOOL,
      resolvedStudentIds: studentIds(1, 'a'),
      feeStructureIds: ['fs-1'],
      academicYear: '2026-2027',
      dueDate: '2026-08-15',
    } as any;
    const inputB = {
      schoolId: SCHOOL_B, // DIFFERENT school
      resolvedStudentIds: studentIds(1, 'b'),
      feeStructureIds: ['fs-1'],
      academicYear: '2026-2027',
      dueDate: '2026-08-15',
    } as any;

    await Promise.all([
      first.worker.run(JOB_ID, inputA, ctx()),
      second.worker.run(JOB_ID_B, inputB, ctx({ schoolId: SCHOOL_B })),
    ]);

    // B must complete BEFORE A because A's markRunning parks for 30ms;
    // they don't share a lock.
    const bDone = events.indexOf('B:markCompleted');
    const aDone = events.indexOf('A:markCompleted');
    expect(bDone).toBeGreaterThanOrEqual(0);
    expect(aDone).toBeGreaterThan(bDone);
    expect(sharedLock.size()).toBe(0);
  });

  it('per-school lock: released even when the worker throws (try/finally invariant)', async () => {
    const sharedLock = new PerSchoolLock();
    const { worker } = makeWorker({
      perSchoolLock: sharedLock,
      sequenceService: {
        incrementSequenceBy: jest.fn().mockRejectedValue(new Error('boom')),
      },
    });

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: studentIds(2),
        feeStructureIds: ['fs-1'],
        academicYear: '2026-2027',
        dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    expect(sharedLock.size()).toBe(0);
  });

  // ────────────────────────────────────────────────────────────────────
  // 7. SchoolName fallback
  // ────────────────────────────────────────────────────────────────────
  it('schoolName fetch throws → falls back to schoolId; worker still completes', async () => {
    const { worker, mocks } = makeWorker({
      identityClient: {
        getSchoolName: jest.fn().mockRejectedValue(new Error('identity 5xx')),
      },
    });

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: studentIds(2),
        feeStructureIds: ['fs-1'],
        academicYear: '2026-2027',
        dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    expect(mocks.jobsService.markCompleted).toHaveBeenCalledTimes(1);
    const generateCalls = mocks.invoicesService.generateForBulkWorker.mock.calls;
    for (const [, dto] of generateCalls) {
      expect(dto.cachedSchoolName).toBe(SCHOOL);
    }
  });

  // ────────────────────────────────────────────────────────────────────
  // 8. appendFailedStudent failure does NOT brick the loop
  // ────────────────────────────────────────────────────────────────────
  it('appendFailedStudent itself throws → worker logs + continues with the remaining students', async () => {
    const { worker, mocks } = makeWorker({
      invoicesService: {
        findBulkDuplicate: jest.fn().mockResolvedValue(null),
        generateForBulkWorker: jest.fn((schoolId, dto) =>
          dto.studentId === 'student-1'
            ? Promise.reject(new Error('synthetic-fail'))
            : Promise.resolve({}),
        ),
        issue: jest.fn(),
      },
      jobsService: {
        markRunning: jest.fn().mockResolvedValue(undefined),
        markCompleted: jest.fn().mockResolvedValue(undefined),
        markFailed: jest.fn().mockResolvedValue(undefined),
        appendFailedStudent: jest.fn().mockRejectedValue(new Error('append-failed')),
        incrementCounter: jest.fn().mockResolvedValue(undefined),
      },
    });

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: studentIds(3),
        feeStructureIds: ['fs-1'],
        academicYear: '2026-2027',
        dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    // The worker still completed (didn't go to markFailed).
    expect(mocks.jobsService.markCompleted).toHaveBeenCalledTimes(1);
    expect(mocks.jobsService.markFailed).not.toHaveBeenCalled();
    // 2 succeeded counter bumps for the survivors.
    const succeededCalls = mocks.jobsService.incrementCounter.mock.calls.filter(
      (c: any) => c[1] === 'succeeded',
    );
    expect(succeededCalls).toHaveLength(2);
  });

  // ────────────────────────────────────────────────────────────────────
  // BULK_INVOICE_GENERATE_CONCURRENCY env override
  // ────────────────────────────────────────────────────────────────────
  it('BULK_INVOICE_GENERATE_CONCURRENCY env clamps to MAX_CONCURRENCY (sanity cap)', async () => {
    const prev = process.env.BULK_INVOICE_GENERATE_CONCURRENCY;
    process.env.BULK_INVOICE_GENERATE_CONCURRENCY = '999'; // way above cap

    try {
      const { worker, mocks } = makeWorker();
      let maxInFlight = 0;
      let inFlight = 0;
      mocks.invoicesService.generateForBulkWorker.mockImplementation(async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setImmediate(r));
        inFlight--;
      });

      await worker.run(
        JOB_ID,
        {
          schoolId: SCHOOL,
          resolvedStudentIds: studentIds(100),
          feeStructureIds: ['fs-1'],
          academicYear: '2026-2027',
          dueDate: '2026-08-15',
        } as any,
        ctx(),
      );

      expect(maxInFlight).toBeLessThanOrEqual(64); // MAX_CONCURRENCY
      expect(maxInFlight).toBeGreaterThan(0);
    } finally {
      if (prev === undefined) delete process.env.BULK_INVOICE_GENERATE_CONCURRENCY;
      else process.env.BULK_INVOICE_GENERATE_CONCURRENCY = prev;
    }
  });

  // ────────────────────────────────────────────────────────────────────
  // PR #341 F3: counter-write failure ≠ student failure
  // The bug: incrementCounter('succeeded') after a successful generate
  // shared the outer try/catch; if it threw, the student was marked
  // failed even though the invoice was already durably in DDB. On retry,
  // duplicate-detection would mis-record it as failed AGAIN. The fix
  // splits into outer try (generation) + inner try (counter bump):
  // generation failure → failedStudentIds; counter failure → log only.
  // ────────────────────────────────────────────────────────────────────
  it('PR #341 F3: succeeded-counter increment failure does NOT mark the student as failed (invoice already durable)', async () => {
    const { worker, mocks } = makeWorker({
      jobsService: {
        markRunning: jest.fn().mockResolvedValue(undefined),
        markCompleted: jest.fn().mockResolvedValue(undefined),
        markFailed: jest.fn().mockResolvedValue(undefined),
        appendFailedStudent: jest.fn().mockResolvedValue(undefined),
        // Every succeeded-bump throws; every skipped-bump succeeds (defensive
        // — we want the assertion to be unambiguous about which counter
        // path raised).
        incrementCounter: jest.fn((_jid: string, counter: string) =>
          counter === 'succeeded'
            ? Promise.reject(new Error('counter-write race'))
            : Promise.resolve(undefined),
        ),
      },
    });

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: studentIds(3),
        feeStructureIds: ['fs-1'],
        academicYear: '2026-2027',
        dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    // Generation succeeded for all 3 students.
    expect(mocks.invoicesService.generateForBulkWorker).toHaveBeenCalledTimes(3);

    // CRITICAL: counter-write failure must NOT mark students as failed.
    // Pre-fix: appendFailedStudent would be called 3× because the catch
    // block treated the counter failure as a student failure.
    expect(mocks.jobsService.appendFailedStudent).not.toHaveBeenCalled();

    // Job still completes successfully (counter drift is bookkeeping,
    // not a generation problem).
    expect(mocks.jobsService.markCompleted).toHaveBeenCalledTimes(1);
    expect(mocks.jobsService.markFailed).not.toHaveBeenCalled();
  });

  it('PR #341 F3: skipped-counter increment failure also does NOT mark the duplicate as failed', async () => {
    const { worker, mocks } = makeWorker({
      invoicesService: {
        findBulkDuplicate: jest.fn().mockResolvedValue(EXISTING_INVOICE), // all dupes
        generateForBulkWorker: jest.fn().mockResolvedValue({}),
        issue: jest.fn(),
      },
      jobsService: {
        markRunning: jest.fn().mockResolvedValue(undefined),
        markCompleted: jest.fn().mockResolvedValue(undefined),
        markFailed: jest.fn().mockResolvedValue(undefined),
        appendFailedStudent: jest.fn().mockResolvedValue(undefined),
        incrementCounter: jest.fn((_jid: string, counter: string) =>
          counter === 'skipped'
            ? Promise.reject(new Error('skipped-counter race'))
            : Promise.resolve(undefined),
        ),
      },
    });

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: studentIds(2),
        feeStructureIds: ['fs-1'],
        academicYear: '2026-2027',
        dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    // generateForBulkWorker NOT called because every student was a dupe.
    expect(mocks.invoicesService.generateForBulkWorker).not.toHaveBeenCalled();
    // Students were dupes, not failures — appendFailedStudent never invoked.
    expect(mocks.jobsService.appendFailedStudent).not.toHaveBeenCalled();
    expect(mocks.jobsService.markCompleted).toHaveBeenCalledTimes(1);
  });

  // ────────────────────────────────────────────────────────────────────
  // PR #341 F4: skipZeroTotal pre-filter (sync↔async parity)
  // Sync generateBulk() at invoices.service.ts ~§1418-1442 short-circuits
  // the whole batch when customLineItems sum + fee-structure amount sum
  // === 0 AND skipZeroTotal is true. The async worker MUST mirror that
  // gate BEFORE reserving sequence numbers (otherwise the operator gets
  // different behavior across the sync/async fork).
  // ────────────────────────────────────────────────────────────────────
  it('PR #341 F4: skipZeroTotal + zero projected gross → early-exit; NO sequence reservation, NO generate calls', async () => {
    const { worker, mocks } = makeWorker({
      // Fee structures sum to 0 — would fail the skipZeroTotal gate.
      feeStructuresService: {
        getFeeFamilies: jest.fn().mockResolvedValue(new Map()),
        getByIds: jest.fn().mockResolvedValue([
          { feeStructureId: 'fs-zero', amount: 0 },
        ]),
      },
    });

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: studentIds(20),
        feeStructureIds: ['fs-zero'],
        academicYear: '2026-2027',
        dueDate: '2026-08-15',
        skipZeroTotal: true,
        // no customLineItems
      } as any,
      ctx(),
    );

    // No sequence reservation — the bug pre-fix wasted 20 numbers per call.
    expect(mocks.sequenceService.incrementSequenceBy).not.toHaveBeenCalled();
    // No per-student work whatsoever.
    expect(mocks.invoicesService.generateForBulkWorker).not.toHaveBeenCalled();
    expect(mocks.jobsService.appendFailedStudent).not.toHaveBeenCalled();
    // Job terminalizes as success with skipped=N, succeeded=0, failed=0.
    expect(mocks.jobsService.markCompleted).toHaveBeenCalledTimes(1);
    const [, completion] = mocks.jobsService.markCompleted.mock.calls[0];
    expect(completion.counters).toEqual({
      succeeded: 0,
      skipped: 20,
      failed: 0,
    });
  });

  it('PR #341 F4: skipZeroTotal:false (or unset) → all students processed even with zero fees (no pre-filter applies)', async () => {
    const { worker, mocks } = makeWorker({
      feeStructuresService: {
        getFeeFamilies: jest.fn().mockResolvedValue(new Map()),
        getByIds: jest.fn().mockResolvedValue([
          { feeStructureId: 'fs-zero', amount: 0 },
        ]),
      },
    });

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: studentIds(5),
        feeStructureIds: ['fs-zero'],
        academicYear: '2026-2027',
        dueDate: '2026-08-15',
        // skipZeroTotal omitted → gate does not fire
      } as any,
      ctx(),
    );

    // Full sequence reservation and full per-student loop.
    expect(mocks.sequenceService.incrementSequenceBy).toHaveBeenCalledTimes(1);
    expect(mocks.invoicesService.generateForBulkWorker).toHaveBeenCalledTimes(5);
  });

  it('PR #341 F4: skipZeroTotal + non-zero customLineItems → pre-filter does NOT fire (customSum saves the batch)', async () => {
    const { worker, mocks } = makeWorker({
      feeStructuresService: {
        getFeeFamilies: jest.fn().mockResolvedValue(new Map()),
        getByIds: jest.fn().mockResolvedValue([
          { feeStructureId: 'fs-zero', amount: 0 },
        ]),
      },
    });

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: studentIds(3),
        feeStructureIds: ['fs-zero'],
        academicYear: '2026-2027',
        dueDate: '2026-08-15',
        skipZeroTotal: true,
        customLineItems: [{ name: 'Picnic', amount: 500, feeType: 'miscellaneous' }],
      } as any,
      ctx(),
    );

    // Custom lines push projected gross > 0 → batch runs normally.
    expect(mocks.sequenceService.incrementSequenceBy).toHaveBeenCalledTimes(1);
    expect(mocks.invoicesService.generateForBulkWorker).toHaveBeenCalledTimes(3);
  });

  it('#1512: the zero-total test is the service\'s (prices for the period), given the job\'s school, fees, period and year', async () => {
    const listedFree = { feeStructureId: 'fs-bus', amount: 0, priceSchedule: [{ feeStructureId: 'fs-bus-v2', effectiveFrom: '2026-08-01', amount: 3000, taxRate: 0, taxType: 'none' }] };
    const { worker, mocks } = makeWorker({
      feeStructuresService: { getFeeFamilies: jest.fn().mockResolvedValue(new Map()), getByIds: jest.fn().mockResolvedValue([listedFree]) },
      // The scheduled price is in force for the period: not a zero batch.
      invoicesService: { isZeroTotalBatch: jest.fn().mockResolvedValue(false) },
    });
    const input = {
      schoolId: SCHOOL, resolvedStudentIds: studentIds(2), feeStructureIds: ['fs-bus'], academicYear: '2026-2027',
      billingPeriod: '2083-05', dueDate: '2026-08-15', skipZeroTotal: true,
    };
    await worker.run(JOB_ID, input as any, ctx());

    expect(mocks.invoicesService.isZeroTotalBatch).toHaveBeenCalledTimes(1);
    const [school, fees, dto] = mocks.invoicesService.isZeroTotalBatch.mock.calls[0];
    expect(school).toBe(SCHOOL);
    expect(fees).toEqual([listedFree]);
    expect(dto).toMatchObject({ billingPeriod: '2083-05', academicYear: '2026-2027' });
    expect(mocks.sequenceService.incrementSequenceBy).toHaveBeenCalledTimes(1);
    expect(mocks.invoicesService.generateForBulkWorker).toHaveBeenCalledTimes(2);
  });

  it('#1512: without skipZeroTotal the zero-total test is not run', async () => {
    const { worker, mocks } = makeWorker();
    await worker.run(JOB_ID, { schoolId: SCHOOL, resolvedStudentIds: studentIds(1), feeStructureIds: ['fs-1'], academicYear: '2026-2027', dueDate: '2026-08-15' } as any, ctx());
    expect(mocks.invoicesService.isZeroTotalBatch).not.toHaveBeenCalled();
  });

  // ────────────────────────────────────────────────────────────────────
  // Issues #344 + #345 — per-stage CW metric emission via
  // FinanceMetricsService. The worker's `timeStage` helper wraps each
  // hot-path step (CheckDup, Generate, CounterWrite) and emits a
  // `<Stage>LatencyMs` metric in the `Edforge/Finance/BulkWorker`
  // namespace. Regression here = silent observability gap; the
  // edforge-finance-performance dashboard widgets go flat.
  // ────────────────────────────────────────────────────────────────────
  it('#345: emits CheckDup + Generate + CounterWrite latency metrics per student on the success path', async () => {
    const { worker, mocks } = makeWorker();
    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: studentIds(3),
        feeStructureIds: ['fs-1'],
        academicYear: '2026-2027',
        dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    // 3 students × 3 stages = 9 per-stage emits.
    const stageEmits = mocks.metricsService.put.mock.calls.filter(
      (c: any[]) => c[0].namespace === 'Edforge/Finance/BulkWorker',
    );
    expect(stageEmits).toHaveLength(9);

    const stagesEmitted = stageEmits.map((c: any[]) => c[0].metricName).sort();
    expect(stagesEmitted).toEqual([
      'CheckDupLatencyMs', 'CheckDupLatencyMs', 'CheckDupLatencyMs',
      'CounterWriteLatencyMs', 'CounterWriteLatencyMs', 'CounterWriteLatencyMs',
      'GenerateLatencyMs', 'GenerateLatencyMs', 'GenerateLatencyMs',
    ]);

    // Every emit carries the right dimensions (schoolId + jobId).
    for (const emit of stageEmits) {
      expect(emit[0].dimensions).toEqual({
        schoolId: SCHOOL,
        jobId: JOB_ID,
      });
      expect(emit[0].unit).toBe('Milliseconds');
      expect(typeof emit[0].value).toBe('number');
      expect(emit[0].value).toBeGreaterThanOrEqual(0);
    }
  });

  it('#345: emits CheckDup + CounterWrite (skipped) metrics on the duplicate-skip path; NO Generate emit', async () => {
    const { worker, mocks } = makeWorker({
      invoicesService: {
        findBulkDuplicate: jest.fn().mockResolvedValue(EXISTING_INVOICE), // all dupes
        generateForBulkWorker: jest.fn().mockResolvedValue({}),
        issue: jest.fn(),
      },
    });

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: studentIds(2),
        feeStructureIds: ['fs-1'],
        academicYear: '2026-2027',
        dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    const stageEmits = mocks.metricsService.put.mock.calls.filter(
      (c: any[]) => c[0].namespace === 'Edforge/Finance/BulkWorker',
    );
    const stages = stageEmits.map((c: any[]) => c[0].metricName);

    // 2 CheckDup + 2 CounterWrite (skipped counter) = 4. NO Generate
    // emits because duplicate-detection short-circuited.
    expect(stages.sort()).toEqual([
      'CheckDupLatencyMs', 'CheckDupLatencyMs',
      'CounterWriteLatencyMs', 'CounterWriteLatencyMs',
    ]);
    expect(stages).not.toContain('GenerateLatencyMs');
  });

  it('#345: emits CheckDup + Generate ONLY on generation failure (no CounterWrite); generationSucceeded=false short-circuits the counter-write timing', async () => {
    const { worker, mocks } = makeWorker({
      invoicesService: {
        findBulkDuplicate: jest.fn().mockResolvedValue(null),
        generateForBulkWorker: jest.fn().mockRejectedValue(new Error('boom')),
        issue: jest.fn(),
      },
    });

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: studentIds(2),
        feeStructureIds: ['fs-1'],
        academicYear: '2026-2027',
        dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    const stageEmits = mocks.metricsService.put.mock.calls.filter(
      (c: any[]) => c[0].namespace === 'Edforge/Finance/BulkWorker',
    );
    const stages = stageEmits.map((c: any[]) => c[0].metricName).sort();
    // 2 CheckDup + 2 Generate (failed) emits; NO CounterWrite (the
    // success-path counter write is gated on `generationSucceeded`).
    expect(stages).toEqual([
      'CheckDupLatencyMs', 'CheckDupLatencyMs',
      'GenerateLatencyMs', 'GenerateLatencyMs',
    ]);
  });

  it('#345: still works when constructed WITHOUT a metrics service (back-compat — the optional ?. on this.metrics.put no-ops cleanly)', async () => {
    // Construct the worker directly without the optional metrics arg.
    // The harness always supplies a mock for the cases above; this
    // test proves the runtime no-op works for legacy callers.
    const noMetricsWorker = new BulkInvoiceGenerateWorker(
      ({
        markRunning: jest.fn().mockResolvedValue(undefined),
        markCompleted: jest.fn().mockResolvedValue(undefined),
        markFailed: jest.fn().mockResolvedValue(undefined),
        appendFailedStudent: jest.fn().mockResolvedValue(undefined),
        incrementCounter: jest.fn().mockResolvedValue(undefined),
      }) as any,
      ({
        findBulkDuplicate: jest.fn().mockResolvedValue(null),
        generateForBulkWorker: jest.fn().mockResolvedValue({}),
        issue: jest.fn(),
      }) as any,
      ({
        incrementSequenceBy: jest.fn().mockResolvedValue({ startValue: 1, endValue: 4 }),
        getInvoiceSequenceType: jest.fn().mockReturnValue('INVOICE#2606'),
        formatInvoiceNumber: jest.fn(() => 'INV-XYZ-2606-0001'),
        currentYYMM: jest.fn().mockReturnValue('2606'),
      }) as any,
      ({ getSchoolName: jest.fn().mockResolvedValue('School') }) as any,
      ({ getFeeFamilies: jest.fn().mockResolvedValue(new Map()), getByIds: jest.fn().mockResolvedValue([{ feeStructureId: 'fs-1' }]) }) as any,
      ({ getCurrency: jest.fn().mockResolvedValue('NPR') }) as any,
      ({ getClient: jest.fn().mockResolvedValue({}) }) as any,
      new PerSchoolLock(),
      // metrics arg omitted on purpose
    );

    await expect(
      noMetricsWorker.run(
        JOB_ID,
        {
          schoolId: SCHOOL,
          resolvedStudentIds: studentIds(2),
          feeStructureIds: ['fs-1'],
          academicYear: '2026-2027',
          dueDate: '2026-08-15',
        } as any,
        ctx(),
      ),
    ).resolves.toBeUndefined();
  });
});

// ──────────────────────────────────────────────────────────────────────
// EPIC-FB FB-3.7 — agreement-aware bulk generation.
//
// The settled-semantics pricing itself lives in InvoicesService (covered
// by invoices.service.agreement.spec.ts); the worker's contract is:
//   (a) ONE AgreementResolutionMemo per job, threaded into EVERY
//       generateForBulkWorker call (resolver JSDoc bulk contract), and
//   (b) a per-student 409 AGREEMENT_ACTIVE from the duplicate-billing
//       guard is recorded as an `agreement_blocked` skip — the student
//       bulk-preview already reports as not eligible — never a failure
//       and never a job abort.
// ──────────────────────────────────────────────────────────────────────
describe('BulkInvoiceGenerateWorker — agreement memo + 409 guard failures (FB-3.7)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('threads ONE Map instance (the per-job memo) into every generateForBulkWorker call', async () => {
    const { worker, mocks } = makeWorker();
    const ids = studentIds(6);

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: ids,
        feeStructureIds: ['fs-1'],
        academicYear: '2026-2027',
        dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    const calls = mocks.invoicesService.generateForBulkWorker.mock.calls;
    expect(calls).toHaveLength(6);
    const memo = calls[0][3];
    expect(memo).toBeInstanceOf(Map);
    for (const call of calls) {
      expect(call[3]).toBe(memo);
    }
  });

  it('mixed-coverage run: one student rejects with 409 AGREEMENT_ACTIVE → recorded as an agreement_blocked skip; siblings + job complete', async () => {
    const conflict = new ConflictException({
      code: 'AGREEMENT_ACTIVE',
      message:
        'This agreement already priced an invoice this term; agreements bill once per term. ' +
        'Pass overrideAgreement to bill standard fees anyway.',
      agreementId: 'agr-1',
      existingInvoiceId: 'inv-9',
      existingInvoiceNumber: 'INV-2026-0009',
      coveredFeeTypes: ['tuition'],
    });
    const { worker, mocks } = makeWorker({
      invoicesService: {
        generateForBulkWorker: jest.fn(
          async (_school: string, dto: any) => {
            if (dto.studentId === 'student-1') throw conflict;
            return {};
          },
        ),
      },
    });
    const ids = studentIds(3);

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: ids,
        feeStructureIds: ['fs-1'],
        academicYear: '2026-2027',
        dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    // A skip, not a failure: "Retry failed only" would only 409 again.
    expect(mocks.jobsService.appendFailedStudent).not.toHaveBeenCalled();
    const skippedCounterCalls = mocks.jobsService.incrementCounter.mock.calls.filter(
      (c: any[]) => c[1] === 'skipped',
    );
    expect(skippedCounterCalls).toHaveLength(1);
    const [, result] = mocks.jobsService.saveGenerateResult.mock.calls[0];
    expect(result.skippedStudents).toEqual([
      { studentId: 'student-1', reason: 'agreement_blocked', invoiceId: 'inv-9' },
    ]);

    // Siblings still generated; job completes normally (NOT markFailed).
    const succeededCounterCalls = mocks.jobsService.incrementCounter.mock.calls.filter(
      (c: any[]) => c[1] === 'succeeded',
    );
    expect(succeededCounterCalls).toHaveLength(2);
    expect(mocks.jobsService.markCompleted).toHaveBeenCalledTimes(1);
    expect(mocks.jobsService.markFailed).not.toHaveBeenCalled();
  });
});

describe('BulkInvoiceGenerateWorker — another school\'s student (F-19, FIN-1.13)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });

  it('a 404 STUDENT_NOT_IN_SCHOOL is a student_not_in_school skip; the rest of the job completes', async () => {
    const notHere = new NotFoundException({ code: 'STUDENT_NOT_IN_SCHOOL', message: 'not a student of this school' });
    const { worker, mocks } = makeWorker({
      invoicesService: {
        generateForBulkWorker: jest.fn(async (_school: string, dto: any) => {
          if (dto.studentId === 'student-2') throw notHere;
          return {};
        }),
      },
    });

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: studentIds(3),
        feeStructureIds: ['fs-1'],
        academicYear: '2026-2027',
        dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    expect(mocks.jobsService.appendFailedStudent).not.toHaveBeenCalled();
    const [, result] = mocks.jobsService.saveGenerateResult.mock.calls[0];
    expect(result.skippedStudents).toEqual([{ studentId: 'student-2', reason: 'student_not_in_school' }]);
    expect(mocks.jobsService.markCompleted).toHaveBeenCalledTimes(1);
  });

  it('any other 404 is still a failure', async () => {
    const { worker, mocks } = makeWorker({
      invoicesService: {
        generateForBulkWorker: jest.fn(async (_school: string, dto: any) => {
          if (dto.studentId === 'student-2') throw new NotFoundException('Student not found: student-2');
          return {};
        }),
      },
    });

    await worker.run(
      JOB_ID,
      { schoolId: SCHOOL, resolvedStudentIds: studentIds(3), feeStructureIds: ['fs-1'], academicYear: '2026-2027', dueDate: '2026-08-15' } as any,
      ctx(),
    );

    expect(mocks.jobsService.appendFailedStudent).toHaveBeenCalledWith(JOB_ID, 'student-2', expect.any(String), expect.anything());
  });
});

// ──────────────────────────────────────────────────────────────────────
// Job result — the created drafts (for "Issue all N") and the skipped
// students, saved before the job is marked succeeded.
// ──────────────────────────────────────────────────────────────────────
describe('BulkInvoiceGenerateWorker — job result', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  const input = (ids: string[], extra: Record<string, unknown> = {}) =>
    ({
      schoolId: SCHOOL,
      resolvedStudentIds: ids,
      feeStructureIds: ['fs-1'],
      academicYear: '2026-2027',
      billingPeriod: 'First Term',
      dueDate: '2026-08-15',
      ...extra,
    }) as any;

  it('saves every created invoice id and every skip with its reason, in input order, then completes pointing at them', async () => {
    const events: string[] = [];
    const { worker, mocks } = makeWorker({
      jobsService: {
        saveGenerateResult: jest.fn(async () => {
          events.push('save');
          return 1;
        }),
        markCompleted: jest.fn(async () => {
          events.push('complete');
        }),
      },
      invoicesService: {
        findBulkDuplicate: jest.fn(async (_schoolId: string, studentId: string) =>
          studentId === 'student-1' ? EXISTING_INVOICE : null,
        ),
        resolveApplicableFeeIds: jest.fn(async (_s: string, studentId: string) =>
          studentId === 'student-3' ? null : ['fs-1'],
        ),
        // Finish out of order: the saved list must still follow the input.
        generateForBulkWorker: jest.fn(async (_s: string, dto: any) => {
          if (dto.studentId === 'student-0') await new Promise(r => setTimeout(r, 5));
          return { id: `inv-${dto.studentId}` };
        }),
      },
    });

    await worker.run(JOB_ID, input(studentIds(5)), ctx());

    expect(mocks.jobsService.saveGenerateResult).toHaveBeenCalledWith(
      { jobId: JOB_ID, schoolId: SCHOOL },
      {
        invoiceIds: ['inv-student-0', 'inv-student-2', 'inv-student-4'],
        skippedStudents: [
          { studentId: 'student-1', reason: 'duplicate', invoiceId: 'inv-existing' },
          { studentId: 'student-3', reason: 'no_applicable_fees' },
        ],
      },
      expect.anything(),
    );
    expect(mocks.jobsService.markCompleted).toHaveBeenCalledWith(
      JOB_ID,
      { output: { resultChunks: 1 } },
      expect.anything(),
    );
    // A poller that sees `succeeded` must find the result already saved.
    expect(events).toEqual(['save', 'complete']);
  });

  it('a failed student is in neither list — it stays on failedStudentIds', async () => {
    const { worker, mocks } = makeWorker({
      invoicesService: {
        generateForBulkWorker: jest.fn(async (_s: string, dto: any) => {
          if (dto.studentId === 'student-1') throw new Error('boom');
          return { id: `inv-${dto.studentId}` };
        }),
      },
    });

    await worker.run(JOB_ID, input(studentIds(2)), ctx());

    const [, result] = mocks.jobsService.saveGenerateResult.mock.calls[0];
    expect(result).toEqual({ invoiceIds: ['inv-student-0'], skippedStudents: [] });
    expect(mocks.jobsService.appendFailedStudent).toHaveBeenCalledWith(
      JOB_ID, 'student-1', 'boom', expect.anything(),
    );
  });

  it('skipZeroTotal early exit records every student as a zero_total skip', async () => {
    const { worker, mocks } = makeWorker({
      feeStructuresService: {
        getFeeFamilies: jest.fn().mockResolvedValue(new Map()),
        getByIds: jest.fn().mockResolvedValue([{ feeStructureId: 'fs-zero', amount: 0 }]),
      },
    });

    await worker.run(JOB_ID, input(studentIds(2), { skipZeroTotal: true }), ctx());

    expect(mocks.jobsService.saveGenerateResult).toHaveBeenCalledWith(
      { jobId: JOB_ID, schoolId: SCHOOL },
      {
        invoiceIds: [],
        skippedStudents: [
          { studentId: 'student-0', reason: 'zero_total' },
          { studentId: 'student-1', reason: 'zero_total' },
        ],
      },
      expect.anything(),
    );
    const [, completion] = mocks.jobsService.markCompleted.mock.calls[0];
    expect(completion.output).toEqual({ resultChunks: 1 });
  });

  it('a result that cannot be saved does not fail the job: it completes without one', async () => {
    const { worker, mocks } = makeWorker({
      jobsService: {
        saveGenerateResult: jest.fn().mockRejectedValue(new Error('ddb down')),
      },
    });

    await worker.run(JOB_ID, input(studentIds(3)), ctx());

    expect(mocks.jobsService.markFailed).not.toHaveBeenCalled();
    expect(mocks.jobsService.markCompleted).toHaveBeenCalledWith(
      JOB_ID,
      { output: {} },
      expect.anything(),
    );
  });
});

describe('BulkInvoiceGenerateWorker — enrollment types', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  const run = (worker: BulkInvoiceGenerateWorker) =>
    worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL,
        resolvedStudentIds: studentIds(3),
        feeStructureIds: ['fs-admission'],
        academicYear: '2083',
        billingPeriod: 'First Term',
        dueDate: '2026-12-01',
      } as any,
      ctx(),
    );

  it('reads the job\'s enrollment types once, before reserving numbers, and resolves every student against them', async () => {
    const events: string[] = [];
    const fees = [{ feeStructureId: 'fs-admission', enrollmentTypes: ['new_admission'] }];
    const { worker, mocks } = makeWorker({
      feeStructuresService: { getFeeFamilies: jest.fn().mockResolvedValue(new Map()), getByIds: jest.fn().mockResolvedValue(fees) },
      invoicesService: {
        seedEnrollmentTypeMemo: jest.fn(async (...args: any[]) => {
          events.push('seed');
          (args[5] as Map<string, string | null>).set('student-1', 'returning');
        }),
      },
      sequenceService: {
        incrementSequenceBy: jest.fn(async () => {
          events.push('reserve');
          return { startValue: 1, endValue: 3 };
        }),
      },
    });

    await run(worker);

    expect(events).toEqual(['seed', 'reserve']);
    const seedArgs = mocks.invoicesService.seedEnrollmentTypeMemo.mock.calls[0];
    expect(seedArgs.slice(0, 4)).toEqual([SCHOOL, fees, '2083', studentIds(3)]);
    // The memo the seed filled is the one each student is resolved against.
    const memo = seedArgs[5];
    for (const call of mocks.invoicesService.resolveBulkStudent.mock.calls) {
      expect(call[7]).toBe(memo);
    }
    expect(mocks.invoicesService.resolveBulkStudent).toHaveBeenCalledTimes(3);
  });

  it('reads the fees\' families once, before reserving numbers, and checks every student against them', async () => {
    const events: string[] = [];
    const fees = [{ feeStructureId: 'fs-admission', academicYear: '2083' }];
    const families = new Map([['fs-admission', new Set(['fs-admission', 'fs-admission-old'])]]);
    const { worker, mocks } = makeWorker({
      feeStructuresService: {
        getByIds: jest.fn().mockResolvedValue(fees),
        getFeeFamilies: jest.fn(async () => {
          events.push('families');
          return families;
        }),
      },
      sequenceService: {
        incrementSequenceBy: jest.fn(async () => {
          events.push('reserve');
          return { startValue: 1, endValue: 3 };
        }),
      },
    });

    await run(worker);

    expect(events).toEqual(['families', 'reserve']);
    expect(mocks.feeStructuresService.getFeeFamilies).toHaveBeenCalledWith(SCHOOL, fees, expect.anything());
    for (const call of mocks.invoicesService.resolveBulkStudent.mock.calls) {
      expect(call[3]).toBe(families);
    }
    expect(mocks.invoicesService.resolveBulkStudent).toHaveBeenCalledTimes(3);
  });

  it('a failed enrollment read fails the job before any number is reserved or invoice written', async () => {
    const { worker, mocks } = makeWorker({
      invoicesService: {
        seedEnrollmentTypeMemo: jest.fn().mockRejectedValue(
          new ServiceUnavailableException({ code: 'ENROLLMENT_TYPES_UNAVAILABLE' }),
        ),
      },
    });

    await run(worker);

    expect(mocks.jobsService.markFailed).toHaveBeenCalledTimes(1);
    expect(mocks.jobsService.markCompleted).not.toHaveBeenCalled();
    expect(mocks.sequenceService.incrementSequenceBy).not.toHaveBeenCalled();
    expect(mocks.invoicesService.generateForBulkWorker).not.toHaveBeenCalled();
  });
});

describe('BulkInvoiceGenerateWorker — the academic year', () => {
  it('writes the year id the request was resolved to on every bill', async () => {
    const { worker, mocks } = makeWorker();

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL, resolvedStudentIds: studentIds(2), feeStructureIds: ['fs-1'],
        academicYear: '2026-2027', academicYearId: 'ay-1', dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    expect(mocks.invoicesService.generateForBulkWorker.mock.calls.map((c: any[]) => c[1].academicYearId)).toEqual(['ay-1', 'ay-1']);
  });
});

describe('BulkInvoiceGenerateWorker — a fee with no set price', () => {
  it('sends the run’s typed amount with every student’s bill', async () => {
    const amounts = [{ feeStructureId: 'fs-1', amount: 350.5 }];
    const { worker, mocks } = makeWorker({
      invoicesService: { atTypedAmounts: jest.fn(async (fees: any[]) => fees.map((f) => ({ ...f, amount: 350.5 }))) } as any,
      feeStructuresService: { getByIds: jest.fn().mockResolvedValue([{ feeStructureId: 'fs-1', amountVaries: true, amount: 0 }]) },
    });

    await worker.run(
      JOB_ID,
      {
        schoolId: SCHOOL, resolvedStudentIds: studentIds(2), feeStructureIds: ['fs-1'], feeAmounts: amounts,
        academicYear: '2026-2027', billingPeriod: 'Museum trip', dueDate: '2026-08-15',
      } as any,
      ctx(),
    );

    expect(mocks.invoicesService.generateForBulkWorker.mock.calls.map((c: any[]) => c[1].feeAmounts)).toEqual([amounts, amounts]);
  });
});
