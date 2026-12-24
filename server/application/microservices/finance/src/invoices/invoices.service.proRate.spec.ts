/**
 * FIN-2.3 (#505) — `proRateOnMidTermEntry` applies on every generation path,
 * not only the enrollment webhook. Owner rule 2026-11-13: only the joining
 * period is pro-rated, from the entry date of the student's enrollment for
 * the invoice's academic year (review H1/H2 on #735).
 */

import { Logger } from '@nestjs/common';
import { InvoicesService, createSiblingDiscountMemo } from './invoices.service';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import { proRateRefusalSkip } from './bulk-generate-result';
import { quartersOf } from '../common/services/pro-rate.service';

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
// 2026-01-01 … 2026-12-30 is 364 days counted inclusively; joining on
// 2026-07-02 leaves 182 of them, exactly half.
const YEAR = { yearId: 'ay-uuid', name: '2082-83', startDate: '2026-01-01', endDate: '2026-12-30' };
const MID_YEAR = '2026-07-02';
const ANNUAL_REASON = `Pro-rated: joined ${MID_YEAR}, billed 2026-01-01 to 2026-12-30 from the join date`;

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
  let identityClient: { getStudentInfo: jest.Mock; getSchoolName: jest.Mock; getAcademicYears: jest.Mock; getStudentEnrollmentForYear: jest.Mock; getTermsForYear: jest.Mock };
  let siblingRules: any[];
  let savedAgreementsFlag: string | undefined;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    siblingRules = [];
    dynamoDBClient = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue(null),
      putItem: jest.fn().mockResolvedValue(undefined),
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
      getStudentEnrollmentForYear: jest.fn().mockResolvedValue({ enrollmentType: 'new', entryDate: MID_YEAR, entrySource: 'admission' }),
      getTermsForYear: jest.fn().mockResolvedValue([
        { termId: 't1', name: 'First Terminal', sequence: 1, startDate: '2026-01-01', endDate: '2026-04-30' },
        { termId: 't2', name: 'Second Terminal', sequence: 2, startDate: '2026-05-01', endDate: '2026-08-31' },
        { termId: 't3', name: 'Final Terminal', sequence: 3, startDate: '2026-09-01', endDate: '2026-12-30' },
      ]),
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
    expect(line.discountReason).toBe(ANNUAL_REASON);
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
    identityClient.getStudentEnrollmentForYear.mockResolvedValue({ enrollmentType: 'new', entryDate: '2025-12-20', entrySource: 'admission' });
    await service.generate(SCHOOL_ID, makeDto(), ctx);
    expect(lineByFs(putEntity(), 'fs-annual')).toMatchObject({ discount: 0, total: 12000 });
    expect(lineByFs(putEntity(), 'fs-annual').proRateDiscount).toBeUndefined();
  });

  it('monthly (#505): the join month is pro-rated, later months bill in full, earlier ones are refused', async () => {
    // Ashadh 2083 contains 2026-07-02.
    await service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-monthly', 'fs-admission'], billingPeriod: '2083-03' }), ctx);
    const joinMonth = lineByFs(putEntity(), 'fs-monthly');
    expect(joinMonth.proRateDiscount).toBeGreaterThan(0);
    expect(joinMonth.total).toBeLessThan(2800);
    expect(lineByFs(putEntity(), 'fs-admission')).toMatchObject({ discount: 0, total: 5000 });

    await service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-monthly'], billingPeriod: 'Shrawan 2083' }), ctx);
    expect(lineByFs(putEntity(), 'fs-monthly')).toMatchObject({ discount: 0, total: 2800 });

    await expect(
      service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-monthly'], billingPeriod: 'Jestha 2083' }), ctx),
    ).rejects.toMatchObject({ response: { code: 'BILLED_BEFORE_JOINING', feeStructureIds: ['fs-monthly'] } });
  });

  it('quarterly (review H2): a quarter before joining is refused; a later one bills in full', async () => {
    const quarterly = { ...FS_ANNUAL, feeStructureId: 'fs-q', name: 'Quarterly', amount: 9000, frequency: 'quarterly' };
    ALL_FS['fs-q'] = quarterly;
    await expect(
      service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-q'], billingPeriod: 'Second Term' }), ctx),
    ).rejects.toMatchObject({ response: { code: 'BILLED_BEFORE_JOINING' } });
    await service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-q'], billingPeriod: 'Fourth Term' }), ctx);
    expect(lineByFs(putEntity(), 'fs-q')).toMatchObject({ discount: 0, total: 9000 });
    delete ALL_FS['fs-q'];
  });

  it('#1512: a fee whose price changes on a date bills the price in force on the bill\'s period', async () => {
    ALL_FS['fs-priced'] = {
      ...FS_FLAT, feeStructureId: 'fs-priced', name: 'Bus', frequency: 'monthly',
      priceSchedule: [{ feeStructureId: 'fs-priced-v2', effectiveFrom: '2026-08-01', amount: 3000, taxRate: 0, taxType: 'none' }],
    };
    const bill = async (billingPeriod: string | undefined, issuedDate = '2026-07-10') => {
      dynamoDBClient.putItem.mockClear();
      dynamoDBClient.transactWrite.mockClear();
      await service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-priced'], billingPeriod, issuedDate }), ctx);
      return lineByFs(putEntity(), 'fs-priced');
    };
    // Asar 2083 is before the change, Bhadra 2083 after it; the line keeps the fee's own id.
    expect(await bill('2083-03')).toMatchObject({ feeStructureId: 'fs-priced', amount: 1000 });
    expect(await bill('2083-05')).toMatchObject({ feeStructureId: 'fs-priced', amount: 3000 });
    // Billed early for a later month: the period decides, not the day of billing.
    expect(await bill('Bhadra', '2026-07-01')).toMatchObject({ amount: 3000 });

    await expect(service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-priced'], billingPeriod: 'Bus round' }), ctx))
      .rejects.toMatchObject({ response: { code: 'FEE_PRICE_PERIOD_UNKNOWN' } });
    identityClient.getAcademicYears.mockResolvedValue(null);
    await expect(service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-priced'], billingPeriod: '2083-05' }), ctx))
      .rejects.toMatchObject({ response: { code: 'PRO_RATE_LOOKUP_UNAVAILABLE' } });
    delete ALL_FS['fs-priced'];
  });

  describe('#1512: skipZeroTotal tests each fee at the price in force for the period', () => {
    const schedule = (amount: number) => [{ feeStructureId: 'fs-bus-v2', effectiveFrom: '2026-08-01', amount, taxRate: 0, taxType: 'none' as const }];
    const BUS_FREE_THEN_PAID = { ...FS_FLAT, feeStructureId: 'fs-bus', name: 'Bus', frequency: 'monthly', amount: 0, priceSchedule: schedule(3000) };
    const BUS_PAID_THEN_FREE = { ...FS_FLAT, feeStructureId: 'fs-bus', name: 'Bus', frequency: 'monthly', amount: 1500, priceSchedule: schedule(0) };
    const batch = (fees: any[], o: Record<string, unknown> = {}) =>
      service.isZeroTotalBatch(SCHOOL_ID, fees, { academicYear: '2082-83', billingPeriod: '2083-05', ...o }, ctx);

    it('a fee listed at 0 is not a zero batch for a period its scheduled price covers, and is one before it', async () => {
      // Bhadra 2083 starts after the change date; Asar 2083 is before it.
      expect(await batch([BUS_FREE_THEN_PAID])).toBe(false);
      expect(await batch([BUS_FREE_THEN_PAID], { billingPeriod: '2083-03' })).toBe(true);
      // The period decides, not the day the run is made (no issued date on a bulk run).
      expect(await batch([BUS_FREE_THEN_PAID], { billingPeriod: 'Bhadra' })).toBe(false);
    });

    it('a fee whose price drops to 0 is a zero batch from the change, and is billed before it', async () => {
      expect(await batch([BUS_PAID_THEN_FREE])).toBe(true);
      expect(await batch([BUS_PAID_THEN_FREE], { billingPeriod: '2083-03' })).toBe(false);
    });

    it('adds custom lines and every fee of the batch; fees with no schedule keep their listed price', async () => {
      const freeOrientation = { ...FS_FLAT, feeStructureId: 'fs-free', amount: 0 };
      expect(await batch([BUS_PAID_THEN_FREE, freeOrientation])).toBe(true);
      expect(await batch([BUS_PAID_THEN_FREE, freeOrientation], { customLineItems: [{ name: 'Picnic', amount: 200, feeType: 'miscellaneous' }] })).toBe(false);
      expect(await batch([BUS_PAID_THEN_FREE, FS_FLAT])).toBe(false);
      expect(await batch([freeOrientation])).toBe(true);
      // No schedule anywhere: no academic-year read, as before #1512.
      identityClient.getAcademicYears.mockClear();
      expect(await batch([freeOrientation, FS_FLAT])).toBe(false);
      expect(identityClient.getAcademicYears).not.toHaveBeenCalled();
    });

    it('a price that cannot be settled never skips the batch: each student is refused with the reason instead', async () => {
      expect(await batch([BUS_PAID_THEN_FREE], { billingPeriod: 'Bus round' })).toBe(false);
      identityClient.getAcademicYears.mockResolvedValue(null);
      expect(await batch([BUS_PAID_THEN_FREE])).toBe(false);
      identityClient.getAcademicYears.mockRejectedValue(new Error('identity down'));
      expect(await batch([BUS_PAID_THEN_FREE])).toBe(false);
    });

    it('generateBulk: a 0-listed fee with a price for the period is billed, not skipped; before the change the batch is skipped', async () => {
      ALL_FS['fs-bus'] = BUS_FREE_THEN_PAID;
      const generate = jest.spyOn(service, 'generate').mockResolvedValue({ invoiceId: 'inv-1' } as any);
      const run = (billingPeriod: string) => service.generateBulk(SCHOOL_ID, {
        selectionMode: 'students', studentIds: [STUDENT_ID], feeStructureIds: ['fs-bus'], academicYear: '2082-83',
        billingPeriod, dueDate: '2026-09-15', skipZeroTotal: true,
      }, ctx);

      const after = await run('2083-05');
      expect(after.skipped).toBe(0);
      expect(generate).toHaveBeenCalledTimes(1);

      generate.mockClear();
      const before = await run('2083-03');
      expect(before).toMatchObject({ generated: 0, skipped: 1, skippedStudents: [{ studentId: STUDENT_ID, reason: 'zero_total' }] });
      expect(generate).not.toHaveBeenCalled();
      generate.mockRestore();
      delete ALL_FS['fs-bus'];
    });
  });

  it('termly (#1515): the join term is pro-rated on the school\'s own terms; a later term bills in full; a failed terms read is a 503', async () => {
    ALL_FS['fs-term'] = { ...FS_ANNUAL, feeStructureId: 'fs-term', name: 'Exam fee', feeType: 'examination', amount: 3000, frequency: 'term' };
    // Joined 2026-07-02: 61 of the Second Terminal's 123 days remain; 3000 × 61 / 123 = 1487.80.
    await service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-term'], billingPeriod: 'Second Terminal' }), ctx);
    expect(lineByFs(putEntity(), 'fs-term')).toMatchObject({ amount: 3000, proRateDiscount: 1512.2, total: 1487.8 });
    expect(identityClient.getTermsForYear).toHaveBeenCalledWith(SCHOOL_ID, 'ay-uuid', ctx);

    await service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-term'], billingPeriod: 'Third Term' }), ctx);
    expect(lineByFs(putEntity(), 'fs-term')).toMatchObject({ discount: 0, total: 3000 });

    dynamoDBClient.putItem.mockClear();
    identityClient.getTermsForYear.mockResolvedValue(null);
    await expect(service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-term'], billingPeriod: 'Second Terminal' }), ctx))
      .rejects.toMatchObject({ response: { code: 'PRO_RATE_LOOKUP_UNAVAILABLE' } });
    expect(dynamoDBClient.putItem).not.toHaveBeenCalled();
    delete ALL_FS['fs-term'];
  });

  it('#1512 + #1515: a termly fee whose price changes on a date bills the price in force on the named term', async () => {
    ALL_FS['fs-term-priced'] = {
      ...FS_ANNUAL, feeStructureId: 'fs-term-priced', name: 'Exam fee', feeType: 'examination', amount: 3000, frequency: 'term',
      proRateOnMidTermEntry: false,
      priceSchedule: [{ feeStructureId: 'fs-term-priced-v2', effectiveFrom: '2026-09-01', amount: 3500, taxRate: 0, taxType: 'none' }],
    };
    const bill = async (billingPeriod: string) => {
      dynamoDBClient.putItem.mockClear();
      dynamoDBClient.transactWrite.mockClear();
      await service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-term-priced'], billingPeriod }), ctx);
      return lineByFs(putEntity(), 'fs-term-priced');
    };
    expect(await bill('Second Terminal')).toMatchObject({ feeStructureId: 'fs-term-priced', amount: 3000 });
    expect(await bill('Final Terminal')).toMatchObject({ feeStructureId: 'fs-term-priced', amount: 3500 });

    identityClient.getTermsForYear.mockResolvedValue(null);
    await expect(service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-term-priced'], billingPeriod: 'Final Terminal' }), ctx))
      .rejects.toMatchObject({ response: { code: 'PRO_RATE_LOOKUP_UNAVAILABLE' } });
    delete ALL_FS['fs-term-priced'];
  });

  it('#1515 follow-up: a term billed under one spelling is refused under another, and the bill claims the term\'s days', async () => {
    const termFee = { ...FS_ANNUAL, feeStructureId: 'fs-term-flat', name: 'Exam', frequency: 'term', proRateOnMidTermEntry: false };
    ALL_FS['fs-term-flat'] = termFee;
    const billed = {
      invoiceId: 'inv-old', invoiceNumber: 'INV-0009', status: 'issued', studentId: STUDENT_ID,
      academicYear: '2082-83', billingPeriod: 'First Terminal', lineItems: [{ feeStructureId: 'fs-term-flat' }],
    };
    const scan = jest.spyOn(service as any, 'scanStudentInvoices').mockResolvedValue([billed]);
    await expect(service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-term-flat'], billingPeriod: 'Term 1' }), ctx))
      .rejects.toMatchObject({ response: { code: 'DUPLICATE_PERIOD' } });

    scan.mockResolvedValue([]);
    await service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-term-flat'], billingPeriod: 'Term 1' }), ctx);
    const entity = putEntity();
    expect(entity.billingPeriodRange).toBe('2026-01-01..2026-04-30');
    expect(entity.periodClaimKeys?.[0]).toContain('#@2026-01-01..2026-04-30');
    delete ALL_FS['fs-term-flat'];
  });

  it('#2066 review: only a fee billed per term reads an ordinal as a term; a quarterly "Q1" keeps the quarter\'s dates', async () => {
    const quarterly = { ...FS_FLAT, feeStructureId: 'fs-q-flat', name: 'Lab', frequency: 'quarterly' };
    ALL_FS['fs-q-flat'] = quarterly;
    await service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-q-flat'], billingPeriod: 'Q1' }), ctx);
    const q1 = quartersOf({ startDate: YEAR.startDate, endDate: YEAR.endDate })[0];
    expect(putEntity().billingPeriodRange).toBe(`${q1.start}..${q1.end}`);
    expect(identityClient.getTermsForYear).not.toHaveBeenCalled();
    delete ALL_FS['fs-q-flat'];
  });

  it('#2066 review: falling back to label text is logged', async () => {
    identityClient.getAcademicYears.mockResolvedValue([]);
    await service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-flat'], billingPeriod: 'Q1' }), ctx);
    expect(putEntity().billingPeriodRange).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.objectContaining({ action: 'invoice.period_range_fallback', reason: 'academic_year_unknown' }));
  });

  it('fees that are not termly do not need the terms: an unreadable terms read still bills', async () => {
    identityClient.getTermsForYear.mockResolvedValue(null);
    await service.generate(SCHOOL_ID, makeDto(), ctx);
    expect(lineByFs(putEntity(), 'fs-annual')).toBeDefined();
  });

  it('a period that names no month cannot price a joiner: refused in generate, a blocker in preview', async () => {
    const dto = makeDto({ feeStructureIds: ['fs-monthly'], billingPeriod: 'Lab top-up' });
    await expect(service.generate(SCHOOL_ID, dto, ctx)).rejects.toMatchObject({ response: { code: 'BILLING_PERIOD_NOT_MAPPED' } });
    const preview = await service.previewInvoice(SCHOOL_ID, dto, ctx);
    expect(preview.blockers).toEqual([expect.objectContaining({ code: 'NOT_APPLICABLE', feeStructureIds: ['fs-monthly'] })]);
  });

  it('review H1: imported, returning and re-enrolled students bill in full; only new admissions and transfers pro-rate', async () => {
    for (const enrollment of [
      { enrollmentType: 'new', entryDate: MID_YEAR, entrySource: 'import' },
      { enrollmentType: 'returning', entryDate: MID_YEAR },
      { enrollmentType: 're_enrollment', entryDate: MID_YEAR },
    ]) {
      identityClient.getStudentEnrollmentForYear.mockResolvedValue(enrollment);
      await service.generate(SCHOOL_ID, makeDto(), ctx);
      expect(lineByFs(putEntity(), 'fs-annual')).toMatchObject({ discount: 0, total: 12000 });
    }
    identityClient.getStudentEnrollmentForYear.mockResolvedValue({ enrollmentType: 'transfer', entryDate: MID_YEAR, entrySource: 'transfer' });
    await service.generate(SCHOOL_ID, makeDto(), ctx);
    expect(lineByFs(putEntity(), 'fs-annual')).toMatchObject({ discount: 6000, total: 6000 });
  });

  it('verification N1: a row written before admissions were marked bills in full, and the preview says why', async () => {
    identityClient.getStudentEnrollmentForYear.mockResolvedValue({ enrollmentType: 'new', entryDate: MID_YEAR });

    await service.generate(SCHOOL_ID, makeDto(), ctx);
    expect(lineByFs(putEntity(), 'fs-annual')).toMatchObject({ discount: 0, total: 12000 });

    const preview = await service.previewInvoice(SCHOOL_ID, makeDto(), ctx);
    expect(preview.blockers).toEqual([]);
    expect(preview.notices).toEqual([
      expect.objectContaining({ code: 'JOIN_DATE_UNVERIFIED', feeStructureIds: ['fs-annual'] }),
    ]);
  });

  it('verification N1: an imported row bills in full with no notice; an admission pro-rates', async () => {
    identityClient.getStudentEnrollmentForYear.mockResolvedValue({ enrollmentType: 'new', entryDate: MID_YEAR, entrySource: 'import' });
    const imported = await service.previewInvoice(SCHOOL_ID, makeDto(), ctx);
    expect(imported.notices).toBeUndefined();
    expect(imported.total).toBe(12000);

    identityClient.getStudentEnrollmentForYear.mockResolvedValue({ enrollmentType: 'new', entryDate: MID_YEAR, entrySource: 'admission' });
    const admitted = await service.previewInvoice(SCHOOL_ID, makeDto(), ctx);
    expect(admitted.notices).toBeUndefined();
    expect(admitted.total).toBe(6000);
  });

  it('review H1: the year\'s enrollment is read, not the student row\'s enrollmentDate', async () => {
    identityClient.getStudentInfo.mockResolvedValue({ studentId: STUDENT_ID, firstName: 'A', lastName: 'B', gradeLevel: '4', enrollmentDate: '2027-02-01' });
    await service.generate(SCHOOL_ID, makeDto(), ctx);
    expect(lineByFs(putEntity(), 'fs-annual')).toMatchObject({ discount: 6000, total: 6000 });
    expect(identityClient.getStudentEnrollmentForYear).toHaveBeenCalledWith(SCHOOL_ID, 'ay-uuid', STUDENT_ID, ctx);
  });

  it('review H1: a join after the year ends is refused, never billed as 0', async () => {
    identityClient.getStudentEnrollmentForYear.mockResolvedValue({ enrollmentType: 'new', entryDate: '2027-01-05', entrySource: 'admission' });
    await expect(service.generate(SCHOOL_ID, makeDto(), ctx)).rejects.toMatchObject({
      response: { code: 'JOIN_DATE_OUTSIDE_YEAR' },
    });
  });

  it('review L1: a failed academic-year or enrollment read is a 503, never a full bill', async () => {
    identityClient.getAcademicYears.mockResolvedValue(null);
    await expect(service.generate(SCHOOL_ID, makeDto(), ctx)).rejects.toMatchObject({
      response: { code: 'PRO_RATE_LOOKUP_UNAVAILABLE' },
    });
    expect(dynamoDBClient.putItem).not.toHaveBeenCalled();
  });

  it('no enrollment for the year, or no term dates: billed in full', async () => {
    identityClient.getStudentEnrollmentForYear.mockResolvedValue(null);
    await service.generate(SCHOOL_ID, makeDto(), ctx);
    expect(lineByFs(putEntity(), 'fs-annual')).toMatchObject({ discount: 0, total: 12000 });

    identityClient.getStudentEnrollmentForYear.mockResolvedValue({ enrollmentType: 'new', entryDate: MID_YEAR, entrySource: 'admission' });
    identityClient.getAcademicYears.mockResolvedValue([{ yearId: 'ay-uuid', name: '2082-83' }]);
    await service.generate(SCHOOL_ID, makeDto(), ctx);
    expect(warnSpy).toHaveBeenCalledWith(expect.objectContaining({ action: 'invoice.pro_rate_skipped', reason: 'term_dates_missing' }));
  });

  it('fees without the flag cost no enrollment read', async () => {
    await service.generate(SCHOOL_ID, makeDto({ feeStructureIds: ['fs-flat'] }), ctx);
    expect(lineByFs(putEntity(), 'fs-flat')).toMatchObject({ discount: 0, total: 1000 });
    expect(identityClient.getStudentEnrollmentForYear).not.toHaveBeenCalled();
  });

  it('an operator discount adds to the pro-rate discount, capped at the fee', async () => {
    await service.generate(SCHOOL_ID, makeDto({ discounts: [{ feeStructureId: 'fs-annual', amount: 1000, reason: 'Hardship' }] }), ctx);
    const line = lineByFs(putEntity(), 'fs-annual');
    expect(line).toMatchObject({ discount: 7000, proRateDiscount: 6000, total: 5000 });
    expect(line.discountReason).toBe(`${ANNUAL_REASON}; Hardship`);

    await service.generate(SCHOOL_ID, makeDto({ discounts: [{ feeStructureId: 'fs-annual', amount: 9000 }] }), ctx);
    expect(lineByFs(putEntity(), 'fs-annual')).toMatchObject({ discount: 12000, total: 0 });
  });

  it('F-09: a sibling rule is priced on the pro-rated base and keeps the pro-rate (12,000 → 5,400)', async () => {
    siblingRules = [siblingRule()];
    await service.generate(SCHOOL_ID, makeDto(), ctx);
    const line = lineByFs(putEntity(), 'fs-annual');
    expect(line).toMatchObject({ amount: 12000, proRateDiscount: 6000, discount: 6600, total: 5400, discountRuleId: 'rule-1' });
    expect(line.discountReason).toBe(`sibling_discount:Sibling 10%; ${ANNUAL_REASON}`);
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
    expect(line.discountReason).toBe(`sibling_discount:Sibling 10%; ${ANNUAL_REASON}; Hardship`);
  });

  it('F-09: operator discount + rule are capped at the pro-rated base', async () => {
    siblingRules = [siblingRule({ type: 'fixed', value: 2000 })];
    await service.generate(SCHOOL_ID, makeDto({ discounts: [{ feeStructureId: 'fs-annual', amount: 5000, reason: 'Hardship' }] }), ctx);
    // pro-rated base 6,000; 5,000 + 2,000 = 7,000 → capped at 6,000.
    expect(lineByFs(putEntity(), 'fs-annual')).toMatchObject({ proRateDiscount: 6000, discount: 12000, total: 0 });
  });

  it('F-09: a full-year student gets the rule added to an operator discount, on the full fee', async () => {
    siblingRules = [siblingRule()];
    identityClient.getStudentEnrollmentForYear.mockResolvedValue({ enrollmentType: 'returning', entryDate: '2025-12-01' });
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
    expect(identityClient.getStudentEnrollmentForYear).not.toHaveBeenCalled();
  });

  it('enrollment invoice with no pro-rate given is not looked up again', async () => {
    await service.generate(SCHOOL_ID, makeDto({ enrollmentId: 'enr-2' }), ctx);
    expect(lineByFs(putEntity(), 'fs-annual')).toMatchObject({ discount: 0, total: 12000 });
    expect(identityClient.getStudentEnrollmentForYear).not.toHaveBeenCalled();
  });

  it('bulk worker: a refused student is a no_applicable_fees skip, matching the bulk preview', async () => {
    const outcome = await service
      .generateForBulkWorker(
        SCHOOL_ID,
        makeDto({ feeStructureIds: ['fs-monthly'], billingPeriod: 'Jestha 2083', preAllocatedInvoiceNumber: 'INV-1', cachedSchoolName: 'S', cachedCurrency: 'NPR' }),
        ctx,
        undefined,
        createSiblingDiscountMemo(),
      )
      .then(() => 'generated', (err) => proRateRefusalSkip(STUDENT_ID, err) ?? 'failure');
    expect(outcome).toEqual({ studentId: STUDENT_ID, reason: 'no_applicable_fees' });
    expect(proRateRefusalSkip(STUDENT_ID, new Error('other'))).toBeNull();
  });
});

// Finance switches refuse when the flag store has never been read; these specs run on an empty, known store.
const savedFinanceFlags = process.env.CORE_FLAGS_JSON;
beforeAll(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); });
afterAll(() => { if (savedFinanceFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedFinanceFlags; });
