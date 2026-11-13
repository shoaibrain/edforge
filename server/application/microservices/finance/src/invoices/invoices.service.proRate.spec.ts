/**
 * FIN-2.3 (#505) — `proRateOnMidTermEntry` applies on every generation path,
 * not only the enrollment webhook. The term is the invoice's academic year;
 * the join date is the student's enrollment date.
 */

import { Logger } from '@nestjs/common';
import { InvoicesService, createSiblingDiscountMemo } from './invoices.service';
import type { InvoiceEntity } from '../common/entities/invoice.entity';

const TENANT_ID = 'tenant-uuid';
const SCHOOL_ID = 'school-uuid';
const STUDENT_ID = 'student-uuid';

const ctx = {
  tenantId: TENANT_ID,
  userId: 'user-1',
  email: 'op@test.com',
  jwtToken: 'jwt',
  role: 'TenantAdmin',
  schoolId: SCHOOL_ID,
} as any;

const FS_ANNUAL = {
  feeStructureId: 'fs-annual',
  name: 'Annual Tuition',
  amount: 12000,
  feeType: 'tuition',
  frequency: 'annual',
  proRateOnMidTermEntry: true,
  gradeLevels: [],
  taxRate: 0,
  taxType: undefined,
  version: 1,
};
const FS_MONTHLY = { ...FS_ANNUAL, feeStructureId: 'fs-monthly', name: 'Monthly Tuition', amount: 2800, frequency: 'monthly' };
const FS_ADMISSION = { ...FS_ANNUAL, feeStructureId: 'fs-admission', name: 'Admission', amount: 5000, feeType: 'admission', frequency: 'one_time', proRateOnMidTermEntry: false };
const FS_FLAT = { ...FS_ANNUAL, feeStructureId: 'fs-flat', name: 'Annual Lab', amount: 1000, feeType: 'lab', proRateOnMidTermEntry: false };
const ALL_FS: Record<string, any> = {
  'fs-annual': FS_ANNUAL,
  'fs-monthly': FS_MONTHLY,
  'fs-admission': FS_ADMISSION,
  'fs-flat': FS_FLAT,
};
// 2026-01-01 … 2026-12-31 is 364 days; joining on 2026-07-02 leaves 182, exactly half.
const YEAR = { yearId: 'ay-uuid', name: '2082-83', startDate: '2026-01-01', endDate: '2026-12-31' };
const MID_YEAR = '2026-07-02';

function siblingRule(overrides: Record<string, any> = {}): any {
  return {
    discountRuleId: 'rule-1',
    schoolId: SCHOOL_ID,
    academicYearId: 'ay-uuid',
    name: 'Sibling 10%',
    type: 'percentage',
    value: 10,
    applicableFeeTypes: ['tuition'],
    condition: { type: 'sibling', minSiblings: 2 },
    priority: 0,
    isActive: true,
    ...overrides,
  };
}

function makeDto(overrides: Record<string, unknown> = {}) {
  return {
    studentId: STUDENT_ID,
    feeStructureIds: ['fs-annual'],
    academicYear: '2082-83',
    billingPeriod: '2083-03',
    dueDate: '2026-08-15',
    issuedDate: '2026-07-10',
    ...overrides,
  } as any;
}

describe('InvoicesService — pro-rating on every generation path (FIN-2.3)', () => {
  let service: InvoicesService;
  let dynamoDBClient: any;
  let agreementResolver: { getActiveAgreementForStudent: jest.Mock };
  let siblingCountResolver: { getActiveSiblingCount: jest.Mock };
  let identityClient: { getStudentInfo: jest.Mock; getSchoolName: jest.Mock; getAcademicYears: jest.Mock };
  let siblingRules: any[];
  let savedAgreementsFlag: string | undefined;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    siblingRules = [];
    dynamoDBClient = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue(null),
      putItem: jest.fn().mockResolvedValue(undefined),
      claimUniqueKey: jest.fn().mockResolvedValue(undefined),
      // BH-1.1 — the agreement-precedence test writes via transactWrite.
      transactWrite: jest.fn().mockResolvedValue(undefined),
      getTableName: jest.fn().mockReturnValue('edforge-finance-test'),
      queryGSI: jest.fn().mockImplementation(async (...args: unknown[]) =>
        args[3] === 'DISCOUNT_RULE'
          ? { items: siblingRules, hasMore: false }
          : { items: [], hasMore: false },
      ),
    };
    agreementResolver = {
      getActiveAgreementForStudent: jest.fn().mockResolvedValue(null),
    };
    siblingCountResolver = {
      getActiveSiblingCount: jest.fn().mockResolvedValue(2),
    };
    // BH-1.4 — AY label→id resolution. The rule fixture pins
    // academicYearId 'ay-uuid'; makeDto's label '2082-83' resolves to it, so
    // the year-scoped filter keeps the rule (matching the pre-BH-1.4 shape).
    identityClient = {
      getStudentInfo: jest.fn().mockResolvedValue({
        studentId: STUDENT_ID,
        firstName: 'Aakriti',
        lastName: 'Sharma',
        gradeLevel: '4',
        enrollmentDate: MID_YEAR,
      }),
      getSchoolName: jest.fn().mockResolvedValue('Test School'),
      getAcademicYears: jest.fn().mockResolvedValue([YEAR]),
    };

    service = new InvoicesService(
      dynamoDBClient,
      { publishInvoiceGenerated: jest.fn().mockResolvedValue(undefined) } as any,
      identityClient as any,
      { getCurrency: jest.fn().mockResolvedValue('NPR') } as any,
      { nextInvoiceNumber: jest.fn().mockResolvedValue('INV-2026-0001') } as any,
      {
        getFeeFamilies: jest.fn().mockResolvedValue(new Map()),
        getByIds: jest.fn(async (_school: string, ids: string[]) =>
          ids.map((id) => ALL_FS[id]).filter(Boolean),
        ),
      } as any,
      {
        getOrCreate: jest.fn().mockResolvedValue({
          accountId: 'account-uuid',
          studentId: STUDENT_ID,
        }),
        recordLedgerEntry: jest.fn().mockResolvedValue(undefined),
      } as any,
      { optimize: jest.fn(async (u: string) => u) } as any,
      agreementResolver as any,
      siblingCountResolver as any,
    );

    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    savedAgreementsFlag = process.env.BILLING_AGREEMENTS_ENABLED;
  });

  afterEach(() => {
    warnSpy.mockRestore();
    if (savedAgreementsFlag === undefined) {
      delete process.env.BILLING_AGREEMENTS_ENABLED;
    } else {
      process.env.BILLING_AGREEMENTS_ENABLED = savedAgreementsFlag;
    }
  });

  // BH-1.1 — the persisted invoice is the bare-putItem Item on the standard
  // path, or the second Put's Item inside the agreement-path transactWrite.
  function putEntity(): InvoiceEntity {
    const putCalls = dynamoDBClient.putItem.mock.calls;
    if (putCalls.length > 0) return putCalls[putCalls.length - 1][1] as InvoiceEntity;
    const transactCalls = dynamoDBClient.transactWrite.mock.calls;
    expect(transactCalls.length).toBeGreaterThan(0);
    const items = transactCalls[transactCalls.length - 1][1] as any[];
    return items.find((it) => it.Put?.Item?.entityType === 'INVOICE').Put.Item as InvoiceEntity;
  }

  function lineByFs(entity: InvoiceEntity, feeStructureId: string) {
    const line = entity.lineItems.find((li) => li.feeStructureId === feeStructureId);
    expect(line).toBeDefined();
    return line!;
  }

  it('manual generate: a mid-year joiner is billed half of an annual pro-rate fee', async () => {
    await service.generate(SCHOOL_ID, makeDto(), ctx);

    const line = lineByFs(putEntity(), 'fs-annual');
    expect(line).toMatchObject({ amount: 12000, discount: 6000, proRateDiscount: 6000, total: 6000 });
    expect(line.discountReason).toBe(`Pro-rated for mid-term enrollment (${MID_YEAR})`);
    expect(putEntity().grandTotal).toBe(6000);
  });

  it('preview prices the same as generate', async () => {
    const preview = await service.previewInvoice(SCHOOL_ID, makeDto(), ctx);
    expect(preview.total).toBe(6000);
    expect(preview.discountTotal).toBe(6000);
  });

  it('bulk worker path pro-rates too', async () => {
    await service.generateForBulkWorker(
      SCHOOL_ID,
      makeDto({ preAllocatedInvoiceNumber: 'INV-2026-0042', cachedSchoolName: 'Test School', cachedCurrency: 'NPR' }),
      ctx,
      undefined,
      createSiblingDiscountMemo(),
    );
    expect(lineByFs(putEntity(), 'fs-annual')).toMatchObject({ discount: 6000, total: 6000 });
  });

  it('a student who joined on or before the term start pays in full', async () => {
    identityClient.getStudentInfo.mockResolvedValue({ studentId: STUDENT_ID, firstName: 'A', lastName: 'B', gradeLevel: '4', enrollmentDate: '2025-12-20' });
    await service.generate(SCHOOL_ID, makeDto(), ctx);
    expect(lineByFs(putEntity(), 'fs-annual')).toMatchObject({ discount: 0, total: 12000 });
    expect(lineByFs(putEntity(), 'fs-annual').proRateDiscount).toBeUndefined();
  });

  it('monthly and one-time fees are billed in full even when flagged (the primitive bills whole months)', async () => {
    await service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-monthly', 'fs-admission'] }), ctx);
    expect(lineByFs(putEntity(), 'fs-monthly')).toMatchObject({ discount: 0, total: 2800 });
    expect(lineByFs(putEntity(), 'fs-admission')).toMatchObject({ discount: 0, total: 5000 });
  });

  it('no enrollment date, or no term dates: billed in full with a warning', async () => {
    identityClient.getStudentInfo.mockResolvedValue({ studentId: STUDENT_ID, firstName: 'A', lastName: 'B', gradeLevel: '4' });
    await service.generate(SCHOOL_ID, makeDto(), ctx);
    expect(lineByFs(putEntity(), 'fs-annual')).toMatchObject({ discount: 0, total: 12000 });
    expect(warnSpy).toHaveBeenCalledWith(expect.objectContaining({ action: 'invoice.pro_rate_skipped', reason: 'enrollment_date_missing' }));

    identityClient.getStudentInfo.mockResolvedValue({ studentId: STUDENT_ID, firstName: 'A', lastName: 'B', gradeLevel: '4', enrollmentDate: MID_YEAR });
    identityClient.getAcademicYears.mockResolvedValue([{ yearId: 'ay-uuid', name: '2082-83' }]);
    await service.generate(SCHOOL_ID, makeDto(), ctx);
    expect(warnSpy).toHaveBeenCalledWith(expect.objectContaining({ reason: 'term_dates_missing' }));
  });

  it('fees without the flag cost no extra identity reads', async () => {
    await service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-flat'] }), ctx);
    expect(lineByFs(putEntity(), 'fs-flat')).toMatchObject({ discount: 0, total: 1000 });
    expect(identityClient.getAcademicYears).not.toHaveBeenCalled();
    expect(identityClient.getStudentInfo).toHaveBeenCalledTimes(1);
  });

  it('an operator discount adds to the pro-rate discount, capped at the fee', async () => {
    await service.generate(SCHOOL_ID, makeDto({ discounts: [{ feeStructureId: 'fs-annual', amount: 1000, reason: 'Hardship' }] }), ctx);
    const line = lineByFs(putEntity(), 'fs-annual');
    expect(line).toMatchObject({ discount: 7000, proRateDiscount: 6000, total: 5000 });
    expect(line.discountReason).toBe(`Pro-rated for mid-term enrollment (${MID_YEAR}); Hardship`);

    await service.generate(SCHOOL_ID, makeDto({ discounts: [{ feeStructureId: 'fs-annual', amount: 9000 }] }), ctx);
    expect(lineByFs(putEntity(), 'fs-annual')).toMatchObject({ discount: 12000, total: 0 });
  });

  it('F-09: a sibling rule is priced on the pro-rated base and keeps the pro-rate (12,000 → 5,400)', async () => {
    siblingRules = [siblingRule()];
    await service.generate(SCHOOL_ID, makeDto(), ctx);
    const line = lineByFs(putEntity(), 'fs-annual');
    expect(line).toMatchObject({ amount: 12000, proRateDiscount: 6000, discount: 6600, total: 5400, discountRuleId: 'rule-1' });
    expect(line.discountReason).toBe(`sibling_discount:Sibling 10%; Pro-rated for mid-term enrollment (${MID_YEAR})`);
  });

  it('F-09: on the webhook path the given pro-rate survives the rule too', async () => {
    siblingRules = [siblingRule()];
    await service.generate(
      SCHOOL_ID,
      makeDto({ enrollmentId: 'enr-3', proRateDiscounts: [{ feeStructureId: 'fs-annual', amount: 6000, reason: 'Pro-rated for mid-term enrollment (2026-07-02)' }] }),
      ctx,
    );
    expect(lineByFs(putEntity(), 'fs-annual')).toMatchObject({ discount: 6600, total: 5400 });
  });

  it('F-09: the rule adds to an operator discount, on the pro-rated base (owner decision)', async () => {
    siblingRules = [siblingRule()];
    await service.generate(SCHOOL_ID, makeDto({ discounts: [{ feeStructureId: 'fs-annual', amount: 1000, reason: 'Hardship' }] }), ctx);
    const line = lineByFs(putEntity(), 'fs-annual');
    // 12,000 − 6,000 pro-rate = 6,000; − 1,000 hardship − 600 (10% of 6,000) = 4,400.
    expect(line).toMatchObject({ proRateDiscount: 6000, discount: 7600, total: 4400 });
    expect(line.discountReason).toBe(`sibling_discount:Sibling 10%; Pro-rated for mid-term enrollment (${MID_YEAR}); Hardship`);
  });

  it('F-09: operator discount + rule are capped at the pro-rated base', async () => {
    siblingRules = [siblingRule({ type: 'fixed', value: 2000 })];
    await service.generate(SCHOOL_ID, makeDto({ discounts: [{ feeStructureId: 'fs-annual', amount: 5000, reason: 'Hardship' }] }), ctx);
    // pro-rated base 6,000; 5,000 + 2,000 = 7,000 → capped at 6,000.
    expect(lineByFs(putEntity(), 'fs-annual')).toMatchObject({ proRateDiscount: 6000, discount: 12000, total: 0 });
  });

  it('F-09: a full-year student gets the rule added to an operator discount, on the full fee', async () => {
    siblingRules = [siblingRule()];
    identityClient.getStudentInfo.mockResolvedValue({
      studentId: STUDENT_ID, firstName: 'A', lastName: 'B', gradeLevel: '4', enrollmentDate: '2025-12-01',
    });
    await service.generate(SCHOOL_ID, makeDto({ discounts: [{ feeStructureId: 'fs-annual', amount: 1000, reason: 'Hardship' }] }), ctx);
    const line = lineByFs(putEntity(), 'fs-annual');
    // No pro-rate: 12,000 − 1,000 − 1,200 (10% of 12,000) = 9,800.
    expect(line.proRateDiscount ?? 0).toBe(0);
    expect(line).toMatchObject({ discount: 2200, total: 9800 });
    expect(line.discountReason).toBe('sibling_discount:Sibling 10%; Hardship');
  });

  it('F-09: a fixed rule larger than the pro-rated base floors the line at 0', async () => {
    siblingRules = [siblingRule({ type: 'fixed', value: 9000 })];
    await service.generate(SCHOOL_ID, makeDto(), ctx);
    expect(lineByFs(putEntity(), 'fs-annual')).toMatchObject({ discount: 12000, total: 0 });
  });

  it('enrollment webhook: the pro-rate it computed from its own term is used as given', async () => {
    await service.generate(
      SCHOOL_ID,
      makeDto({
        enrollmentId: 'enr-1',
        proRateDiscounts: [{ feeStructureId: 'fs-annual', amount: 3000, reason: 'Pro-rated for mid-term enrollment (2026-04-01)' }],
      }),
      ctx,
    );
    expect(lineByFs(putEntity(), 'fs-annual')).toMatchObject({ discount: 3000, proRateDiscount: 3000, total: 9000 });
    expect(identityClient.getAcademicYears).not.toHaveBeenCalled();
  });

  it('enrollment invoice with no pro-rate given is not looked up again', async () => {
    await service.generate(SCHOOL_ID, makeDto({ enrollmentId: 'enr-2' }), ctx);
    expect(lineByFs(putEntity(), 'fs-annual')).toMatchObject({ discount: 0, total: 12000 });
    expect(identityClient.getAcademicYears).not.toHaveBeenCalled();
  });
});
