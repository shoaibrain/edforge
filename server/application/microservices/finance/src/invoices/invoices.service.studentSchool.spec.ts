import { ServiceUnavailableException } from '@nestjs/common';
/**
 * F-19 / FIN-1.12 — single-invoice generation, preview and billable fees
 * refuse a student whom academics places at another school
 * (404 STUDENT_NOT_IN_SCHOOL). Setup borrowed from
 * invoices.service.generate.gradeLevel.spec.ts.
 */

import { Logger } from '@nestjs/common';
import { InvoicesService } from './invoices.service';
import { studentNotInSchoolSkip } from './bulk-generate-result';

const TENANT_ID = 'tenant-uuid';
const SCHOOL_ID = 'school-uuid';
const STUDENT_ID = 'student-uuid';
const ACCOUNT_ID = 'account-uuid';

const ctx = {
  tenantId: TENANT_ID,
  userId: 'user-1',
  jwtToken: 'jwt',
  role: 'TenantAdmin',
  schoolId: SCHOOL_ID,
} as any;

function makeFeeStructure(opts: { gradeLevels?: string[] } = {}) {
  return {
    feeStructureId: 'fs-1',
    name: 'Monthly Tuition',
    amount: 1000,
    quantity: 1,
    feeType: 'tuition',
    frequency: 'monthly', // NOT one_time → skips duplicate-detection scan
    gradeLevels: opts.gradeLevels ?? [], // empty → no per-grade restriction
    taxRate: 0,
    taxType: 'none',
    version: 1,
  };
}

function makeDto(overrides: Partial<{ gradeLevel: string; enrollmentId: string }> = {}) {
  return {
    studentId: STUDENT_ID,
    feeStructureIds: ['fs-1'],
    academicYear: '2025-2026',
    // A monthly fee needs a billing period (FIN-2.8).
    billingPeriod: '2026-04',
    dueDate: '2026-08-15',
    enrollmentId: 'enr-1', // bypass duplicate-detection too (defensive)
    ...overrides,
  } as any;
}

describe('InvoicesService — a student of another school is refused (FIN-1.12)', () => {
  let service: InvoicesService;
  let dynamoDBClient: any;
  let identityClient: any;
  let feeStructuresService: any;
  let studentAccountsService: any;
  let sequenceService: any;
  let tenantSettings: any;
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
    };
    identityClient = {
      getStudentInfo: jest.fn(),
      getSchoolName: jest.fn().mockResolvedValue('Test School'),
    };
    feeStructuresService = {
      getByIds: jest.fn().mockResolvedValue([makeFeeStructure()]),
      listActiveForYear: jest.fn().mockResolvedValue([makeFeeStructure()]),
      getFeeFamilies: jest.fn().mockResolvedValue(new Map()),
    };
    studentAccountsService = {
      getOrCreate: jest.fn().mockResolvedValue({
        accountId: ACCOUNT_ID,
        studentId: STUDENT_ID,
      }),
    };
    sequenceService = {
      nextInvoiceNumber: jest.fn().mockResolvedValue('INV-2026-0001'),
    };
    tenantSettings = {
      getCurrency: jest.fn().mockResolvedValue('NPR'),
    };

    service = new InvoicesService(
      dynamoDBClient,
      {
        // Fire-and-forget event emitter — tested elsewhere; here we
        // just need it not to throw.
        publishInvoiceGenerated: jest.fn().mockResolvedValue(undefined),
        publishInvoiceIssued: jest.fn().mockResolvedValue(undefined),
      } as any,
      identityClient,
      tenantSettings,
      sequenceService,
      feeStructuresService,
      studentAccountsService,

      { optimize: jest.fn(async (u) => u) } as any, // pdfLogoOptimizer (Plan §5d)
    );

    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  const OTHER_SCHOOL = 'other-school-uuid';
  const studentAt = (schoolId?: string) =>
    identityClient.getStudentInfo.mockResolvedValue({ studentId: STUDENT_ID, schoolId, firstName: 'A', lastName: 'B', gradeLevel: '5' });
  const refusal = { response: expect.objectContaining({ code: 'STUDENT_NOT_IN_SCHOOL' }) };

  it('generate refuses before any write', async () => {
    studentAt(OTHER_SCHOOL);
    await expect(service.generate(SCHOOL_ID, makeDto(), ctx)).rejects.toMatchObject(refusal);
    expect(dynamoDBClient.putItem).not.toHaveBeenCalled();
    expect(studentAccountsService.getOrCreate).not.toHaveBeenCalled();
    expect(sequenceService.nextInvoiceNumber).not.toHaveBeenCalled();
  });

  it('preview refuses', async () => {
    studentAt(OTHER_SCHOOL);
    await expect(service.previewInvoice(SCHOOL_ID, makeDto(), ctx)).rejects.toMatchObject(refusal);
  });

  it('billable fees refuses', async () => {
    studentAt(OTHER_SCHOOL);
    await expect(service.getBillableFees(SCHOOL_ID, STUDENT_ID, { academicYear: '2025-2026' }, ctx)).rejects.toMatchObject(refusal);
  });

  describe('after FIN-1.15, academics answers 404 for a student not at this school (review B2)', () => {
    const unconfirmed = () => identityClient.getStudentInfo.mockResolvedValue(null);

    it('generate refuses with STUDENT_NOT_IN_SCHOOL before any write', async () => {
      unconfirmed();
      await expect(service.generate(SCHOOL_ID, makeDto(), ctx)).rejects.toMatchObject({ status: 404, ...refusal });
      expect(dynamoDBClient.putItem).not.toHaveBeenCalled();
      expect(studentAccountsService.getOrCreate).not.toHaveBeenCalled();
    });

    it('preview refuses with STUDENT_NOT_IN_SCHOOL', async () => {
      unconfirmed();
      await expect(service.previewInvoice(SCHOOL_ID, makeDto(), ctx)).rejects.toMatchObject(refusal);
    });

    it('billable fees refuses with STUDENT_NOT_IN_SCHOOL', async () => {
      unconfirmed();
      await expect(service.getBillableFees(SCHOOL_ID, STUDENT_ID, { academicYear: '2025-2026' }, ctx)).rejects.toMatchObject(refusal);
    });

    it('a bulk run records the student as a student_not_in_school skip, not a failure', async () => {
      identityClient.getStudentInfo.mockImplementation(async (id: string) =>
        id === STUDENT_ID ? null : { studentId: id, schoolId: SCHOOL_ID, firstName: 'A', lastName: 'B', gradeLevel: '5' },
      );
      const generated = await service
        .generate(SCHOOL_ID, makeDto(), ctx)
        .then(() => 'generated', (err) => studentNotInSchoolSkip(STUDENT_ID, err));
      expect(generated).toEqual({ studentId: STUDENT_ID, reason: 'student_not_in_school' });
    });
  });

  describe('an academics outage is retryable, never "not in school" (review N2)', () => {
    const outage = () =>
      identityClient.getStudentInfo.mockRejectedValue(
        new ServiceUnavailableException({ code: 'IDENTITY_UNAVAILABLE', message: 'try again' }),
      );

    it('generate, preview and billable fees ask for the strict lookup', async () => {
      identityClient.getStudentInfo.mockResolvedValue(null);
      await expect(service.previewInvoice(SCHOOL_ID, makeDto(), ctx)).rejects.toMatchObject(refusal);
      await expect(service.generate(SCHOOL_ID, makeDto(), ctx)).rejects.toMatchObject(refusal);
      await expect(service.getBillableFees(SCHOOL_ID, STUDENT_ID, { academicYear: '2025-2026' }, ctx)).rejects.toMatchObject(refusal);
      const calls = identityClient.getStudentInfo.mock.calls;
      expect(calls).toHaveLength(3);
      for (const call of calls) expect(call[2]).toEqual({ strict: true });
    });

    it('generate answers 503 and writes nothing', async () => {
      outage();
      await expect(service.generate(SCHOOL_ID, makeDto(), ctx)).rejects.toMatchObject({ status: 503 });
      expect(dynamoDBClient.putItem).not.toHaveBeenCalled();
    });

    it('a bulk run records the student as a failure (retryable), not a student_not_in_school skip', async () => {
      outage();
      const outcome = await service
        .generate(SCHOOL_ID, makeDto(), ctx)
        .then(() => 'generated', (err) => studentNotInSchoolSkip(STUDENT_ID, err) ?? 'failure');
      expect(outcome).toBe('failure');
    });
  });

  it('a student of this school is previewed as before', async () => {
    studentAt(SCHOOL_ID);
    await expect(service.previewInvoice(SCHOOL_ID, makeDto(), ctx)).resolves.toMatchObject({ blockers: [] });
  });

  it('generate still works for a student of this school', async () => {
    studentAt(SCHOOL_ID);
    await expect(service.generate(SCHOOL_ID, makeDto(), ctx)).resolves.toBeDefined();
  });
});

describe('InvoicesService.generateForBulkWorker — a student of another school is refused (FIN-1.13)', () => {
  it('throws 404 STUDENT_NOT_IN_SCHOOL before writing', async () => {
    const dynamoDBClient: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue(null),
      putItem: jest.fn(),
      query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
      transactWrite: jest.fn(),
    };
    const studentAccountsService: any = { getOrCreate: jest.fn() };
    const service = new InvoicesService(
      dynamoDBClient,
      {} as any,
      {
        getStudentInfo: jest.fn().mockResolvedValue({ studentId: STUDENT_ID, schoolId: 'other-school-uuid', firstName: 'A', lastName: 'B', gradeLevel: '5' }),
        getSchoolName: jest.fn().mockResolvedValue('Test School'),
      } as any,
      { getCurrency: jest.fn().mockResolvedValue('NPR') } as any,
      { nextInvoiceNumber: jest.fn() } as any,
      { getByIds: jest.fn().mockResolvedValue([makeFeeStructure()]), getFeeFamilies: jest.fn().mockResolvedValue(new Map()) } as any,
      studentAccountsService,
      { optimize: jest.fn(async (u) => u) } as any,
    );

    await expect(
      service.generateForBulkWorker(SCHOOL_ID, { ...makeDto(), preAllocatedInvoiceNumber: 'INV-1' } as any, ctx),
    ).rejects.toMatchObject({ response: expect.objectContaining({ code: 'STUDENT_NOT_IN_SCHOOL' }) });
    expect(studentAccountsService.getOrCreate).not.toHaveBeenCalled();
    expect(dynamoDBClient.putItem).not.toHaveBeenCalled();
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });
});

// Finance switches refuse when the flag store has never been read; these specs run on an empty, known store.
const savedFinanceFlags = process.env.CORE_FLAGS_JSON;
beforeAll(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); });
afterAll(() => { if (savedFinanceFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedFinanceFlags; });
