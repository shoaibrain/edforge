/**
 * `InvoicesService.generate` — billing-period duplicate guard (step 1e).
 *
 * Step 1c only guards `frequency === 'one_time'` fees, so recurring tuition
 * had no protection on the single-invoice path: an operator billing students
 * one at a time could issue a second "Kartik" invoice for the same student
 * and never be told. The bulk worker has always run `hasDuplicateInvoice`
 * (skipping duplicates silently, which is right for a cohort run); step 1e
 * runs the same check here and refuses loudly, because the operator asked
 * for one named invoice.
 *
 * Pins the four behaviours that make the guard safe to ship:
 *   1. active invoice, same period + same fees  → 409, nothing written
 *   2. different billing period                  → generates normally
 *   3. cancelled invoice for the same period     → NOT a duplicate
 *   4. `billingPeriod` absent / `overrideAgreement` set → guard skipped
 *      entirely (no GSI2 scan at all — matches the FB-3.4 contract)
 */

import { ConflictException, Logger } from '@nestjs/common';
import { InvoicesService } from './invoices.service';

const TENANT_ID = 'tenant-uuid';
const SCHOOL_ID = 'school-uuid';
const STUDENT_ID = 'student-uuid';
const ACCOUNT_ID = 'account-uuid';
const PERIOD = 'Kartik 2083';

const ctx = {
  tenantId: TENANT_ID,
  userId: 'user-1',
  jwtToken: 'jwt',
  role: 'TenantAdmin',
  schoolId: SCHOOL_ID,
} as any;

/** Monthly (not one_time) so step 1c's scan never runs — 1e is isolated. */
function makeFeeStructure() {
  return {
    feeStructureId: 'fs-monthly',
    name: 'Monthly Tuition',
    amount: 3200,
    quantity: 1,
    feeType: 'tuition',
    frequency: 'monthly',
    gradeLevels: [],
    taxRate: 0,
    taxType: 'none',
    version: 1,
  };
}

function makeDto(overrides: Record<string, unknown> = {}) {
  return {
    studentId: STUDENT_ID,
    feeStructureIds: ['fs-monthly'],
    academicYear: '2026-2027',
    dueDate: '2026-11-20',
    billingPeriod: PERIOD,
    ...overrides,
  } as any;
}

/** An existing invoice row as the GSI2 scan would return it. */
function existingInvoice(overrides: Record<string, unknown> = {}) {
  return {
    invoiceId: 'inv-existing',
    studentId: STUDENT_ID,
    status: 'issued',
    billingPeriod: PERIOD,
    lineItems: [{ feeStructureId: 'fs-monthly', amount: 3200 }],
    ...overrides,
  };
}

describe('InvoicesService.generate — billing-period duplicate guard (1e)', () => {
  let service: InvoicesService;
  let dynamoDBClient: any;
  let identityClient: any;
  let feeStructuresService: any;
  let studentAccountsService: any;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    dynamoDBClient = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue(null),
      putItem: jest.fn().mockResolvedValue(undefined),
      getTableName: jest.fn().mockReturnValue('edforge-finance-test'),
      transactWrite: jest.fn(async function (this: any, client: unknown, items: any[]) {
      // The invoice is written in one transaction with its number claim; the
      // assertions read it back from putItem.
      for (const it of items ?? []) if (it?.Put?.Item?.entityType === 'INVOICE') await this.putItem(client, it.Put.Item);
    }),
      query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
      queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    };
    identityClient = {
      getStudentInfo: jest.fn().mockResolvedValue({
        studentId: STUDENT_ID,
        firstName: 'Abishek',
        lastName: 'Thakur',
        gradeLevel: '9',
      }),
      getSchoolName: jest.fn().mockResolvedValue('Test School'),
    };
    feeStructuresService = { getFeeFamilies: jest.fn().mockResolvedValue(new Map()), getByIds: jest.fn().mockResolvedValue([makeFeeStructure()]) };
    studentAccountsService = {
      getOrCreate: jest.fn().mockResolvedValue({ accountId: ACCOUNT_ID, studentId: STUDENT_ID }),
    };

    service = new InvoicesService(
      dynamoDBClient,
      {
        publishInvoiceGenerated: jest.fn().mockResolvedValue(undefined),
        publishInvoiceIssued: jest.fn().mockResolvedValue(undefined),
      } as any,
      identityClient,
      { getCurrency: jest.fn().mockResolvedValue('NPR') } as any,
      { nextInvoiceNumber: jest.fn().mockResolvedValue('INV-2026-0001') } as any,
      feeStructuresService,
      studentAccountsService,
      { optimize: jest.fn(async (u: unknown) => u) } as any,
    );

    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => warnSpy.mockRestore());

  /** GSI2 INVOICE scans issued by the guard. */
  function guardScans() {
    return dynamoDBClient.queryGSI.mock.calls.filter(
      (c: unknown[]) => c[1] === 'GSI2' && c[3] === 'INVOICE',
    );
  }

  it('active invoice for the same period + fees → 409, nothing written', async () => {
    dynamoDBClient.queryGSI.mockResolvedValue({ items: [existingInvoice()], hasMore: false });

    let thrown: unknown;
    try {
      await service.generate(SCHOOL_ID, makeDto(), ctx);
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(ConflictException);
    expect((thrown as ConflictException).message).toContain(PERIOD);
    expect(dynamoDBClient.putItem).not.toHaveBeenCalled();
  });

  it('same fees under a DIFFERENT billing period → generates normally', async () => {
    dynamoDBClient.queryGSI.mockResolvedValue({
      items: [existingInvoice({ billingPeriod: 'Ashoj 2083' })],
      hasMore: false,
    });

    await expect(
      service.generate(SCHOOL_ID, makeDto(), ctx),
    ).resolves.toBeDefined();
    expect(dynamoDBClient.putItem).toHaveBeenCalled();
  });

  it('a CANCELLED invoice for the same period is not a duplicate', async () => {
    dynamoDBClient.queryGSI.mockResolvedValue({
      items: [existingInvoice({ status: 'cancelled' })],
      hasMore: false,
    });

    await expect(
      service.generate(SCHOOL_ID, makeDto(), ctx),
    ).resolves.toBeDefined();
    expect(dynamoDBClient.putItem).toHaveBeenCalled();
  });

  it('no billingPeriod on a monthly fee → 400 BILLING_PERIOD_REQUIRED before any scan (FIN-2.8)', async () => {
    await expect(service.generate(SCHOOL_ID, makeDto({ billingPeriod: undefined }), ctx)).rejects.toMatchObject({
      status: 400,
      response: expect.objectContaining({ code: 'BILLING_PERIOD_REQUIRED' }),
    });
    expect(guardScans()).toHaveLength(0);
  });

  it('FIN-AG.6 — overrideAgreement still runs the period guard', async () => {
    await service.generate(SCHOOL_ID, makeDto({ overrideAgreement: true, overrideReason: 'Family asked for catalog billing' }), ctx);
    expect(guardScans().length).toBeGreaterThan(0);
  });
});

// Finance switches refuse when the flag store has never been read; these specs run on an empty, known store.
const savedFinanceFlags = process.env.CORE_FLAGS_JSON;
beforeAll(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); });
afterAll(() => { if (savedFinanceFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedFinanceFlags; });
