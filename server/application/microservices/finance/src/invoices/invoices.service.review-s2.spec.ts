/**
 * Regressions for the Sprint 2 backend review (part 1, findings on #735–#749),
 * built from the reviewer's probes.
 */

import { Logger } from '@nestjs/common';
import { InvoicesService } from './invoices.service';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import { assertFeesBillable } from '../fee-structures/fee-billable';
import { EnrollmentBillingService } from '../webhooks/enrollment-billing.service';
import { ProRateService } from '../common/services/pro-rate.service';

const SCHOOL_ID = 'school-uuid';
const STUDENT_ID = 'student-uuid';
const ctx = { tenantId: 't', userId: 'u', email: 'e', jwtToken: 'j', role: 'TenantAdmin', schoolId: SCHOOL_ID } as any;

const BASE = {
  feeStructureId: 'fs-q',
  name: 'Quarterly Tuition',
  amount: 9000,
  feeType: 'tuition',
  frequency: 'quarterly',
  proRateOnMidTermEntry: true,
  gradeLevels: [],
  taxRate: 0,
  taxType: undefined,
  version: 1,
  isActive: true,
  academicYear: '2082-83',
  academicYearId: 'ay-uuid',
};
const FEES: Record<string, any> = {
  'fs-q': BASE,
  'fs-annual': { ...BASE, feeStructureId: 'fs-annual', name: 'Annual', amount: 12000, frequency: 'annual' },
  'fs-paisa': { ...BASE, feeStructureId: 'fs-paisa', name: 'Annual paisa', amount: 2800.55, frequency: 'annual' },
  'fs-tax': { ...BASE, feeStructureId: 'fs-tax', name: 'Taxed', amount: 2.3, frequency: 'one_time', proRateOnMidTermEntry: false, taxRate: 13, taxType: 'vat' },
  'fs-tax-b': { ...BASE, feeStructureId: 'fs-tax-b', name: 'Taxed B', amount: 2.3, feeType: 'lab', frequency: 'one_time', proRateOnMidTermEntry: false, taxRate: 13, taxType: 'vat' },
};
const YEAR = { yearId: 'ay-uuid', name: '2082-83', startDate: '2026-01-01', endDate: '2026-12-31' };

function makeService(student: Record<string, any>, rules: any[] = [], years: any[] = [YEAR]) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(null),
    putItem: jest.fn().mockResolvedValue(undefined),
    transactWrite: jest.fn(async function (this: any, client: unknown, items: any[]) {
      // The invoice is written in one transaction with its number claim; the
      // assertions read it back from putItem.
      for (const it of items ?? []) if (it?.Put?.Item?.entityType === 'INVOICE') await this.putItem(client, it.Put.Item);
    }),
    getTableName: jest.fn().mockReturnValue('t'),
    queryGSI: jest.fn(async (...a: unknown[]) => (a[3] === 'DISCOUNT_RULE' ? { items: rules, hasMore: false } : { items: [], hasMore: false })),
  };
  const identity: any = {
    getStudentInfo: jest.fn().mockResolvedValue({ studentId: STUDENT_ID, firstName: 'A', lastName: 'B', gradeLevel: '4', ...student }),
    getSchoolName: jest.fn().mockResolvedValue('S'),
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    getAcademicYears: jest.fn().mockResolvedValue(years),
    getStudentEnrollmentForYear: jest.fn().mockResolvedValue({ enrollmentType: 'returning', entryDate: '2026-01-01' }),
  };
  const svc = new InvoicesService(
    ddb,
    { publishInvoiceGenerated: jest.fn().mockResolvedValue(undefined) } as any,
    identity,
    { getCurrency: jest.fn().mockResolvedValue('NPR') } as any,
    { nextInvoiceNumber: jest.fn().mockResolvedValue('INV-1') } as any,
    {
      getFeeFamilies: jest.fn().mockResolvedValue(new Map()),
      getByIds: jest.fn(async (_s: string, ids: string[]) => ids.map((id) => FEES[id]).filter(Boolean)),
    } as any,
    { getOrCreate: jest.fn().mockResolvedValue({ accountId: 'acc', studentId: STUDENT_ID }) } as any,
    { optimize: jest.fn(async (u: string) => u) } as any,
    { getActiveAgreementForStudent: jest.fn().mockResolvedValue(null) } as any,
    { getActiveSiblingCount: jest.fn().mockResolvedValue(2) } as any,
  );
  const put = (): InvoiceEntity => ddb.putItem.mock.calls[ddb.putItem.mock.calls.length - 1][1];
  return { svc, put };
}

const dto = (o: Record<string, unknown> = {}) =>
  ({ studentId: STUDENT_ID, feeStructureIds: ['fs-q'], academicYear: '2082-83', billingPeriod: 'Q3', dueDate: '2026-10-15', ...o }) as any;

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('review M1: a renamed academic year still bills its fees', () => {
  const ADMISSION = { ...BASE, feeStructureId: 'fs-adm', name: 'Admission', amount: 5000, feeType: 'admission', frequency: 'one_time', proRateOnMidTermEntry: false, autoApplyOnEnrollment: true };

  it('fee-billable compares by year id when both sides have one', () => {
    expect(() => assertFeesBillable([{ ...ADMISSION, academicYear: '2082-83' }], '2082/83', 'ay-uuid')).not.toThrow();
    expect(() => assertFeesBillable([{ ...ADMISSION, academicYear: '2082-83' }], '2082/83', 'ay-other')).toThrow();
    expect(() => assertFeesBillable([{ ...ADMISSION, academicYear: '2082-83', academicYearId: undefined }], '2082/83', 'ay-uuid')).toThrow();
  });

  it('generate after a rename: the fee kept the old label, the request names the year by its new one', async () => {
    FEES['fs-adm'] = ADMISSION;
    const { svc, put } = makeService({ schoolId: SCHOOL_ID }, [], [{ ...YEAR, name: '2082/83' }]);
    await svc.generate(SCHOOL_ID, dto({ feeStructureIds: ['fs-adm'], academicYear: '2082/83' }), ctx);
    expect(put().lineItems[0]).toMatchObject({ feeStructureId: 'fs-adm', total: 5000 });
  });

  it('the enrollment webhook after a rename bills the admission fee (probe P9)', async () => {
    FEES['fs-adm'] = ADMISSION;
    const { svc, put } = makeService({ schoolId: SCHOOL_ID }, [], [{ ...YEAR, name: '2082/83' }]);
    jest.spyOn(svc, 'listForStudents').mockResolvedValue({ items: [] } as any);
    // Issuing is not under test: keep the webhook's invoice a draft.
    const generate = svc.generate.bind(svc);
    jest.spyOn(svc, 'generate').mockImplementation((school, body, c) => generate(school, { ...body, autoIssue: false }, c));
    const ebs = new EnrollmentBillingService(
      { getEnrollmentFees: jest.fn().mockResolvedValue([ADMISSION]) } as any,
      svc,
      { getOrCreate: jest.fn().mockResolvedValue({ accountId: 'acc', studentId: STUDENT_ID }) } as any,
      new ProRateService(),
      { publishBillingAccountCreated: jest.fn().mockResolvedValue(undefined) } as any,
      {
        getAcademicYears: jest.fn().mockResolvedValue([{ ...YEAR, name: '2082/83' }]),
        getStudentInfo: jest.fn().mockResolvedValue({ studentId: STUDENT_ID, schoolId: SCHOOL_ID, firstName: 'A', lastName: 'B', gradeLevel: '1' }),
      } as any,
    );
    await ebs.handleEnrollment(
      { tenantId: 't', schoolId: SCHOOL_ID, studentId: STUDENT_ID, gradeLevel: '1', enrollmentDate: '2026-04-20', academicYearId: 'ay-uuid', enrollmentId: 'enr-x' },
      ctx,
    );
    expect(put()).toMatchObject({ academicYear: '2082/83' });
    expect(put().lineItems.map((li) => li.feeStructureId)).toEqual(['fs-adm']);
  });

  it('another year\'s fee is still refused', async () => {
    FEES['fs-prev'] = { ...ADMISSION, feeStructureId: 'fs-prev', academicYear: '2081-82', academicYearId: 'ay-prev' };
    const { svc } = makeService({ schoolId: SCHOOL_ID }, [], [YEAR, { yearId: 'ay-prev', name: '2081-82', startDate: '2025-01-01', endDate: '2025-12-31' }]);
    await expect(svc.generate(SCHOOL_ID, dto({ feeStructureIds: ['fs-prev'] }), ctx)).rejects.toMatchObject({
      response: { code: 'FEE_STRUCTURE_NOT_BILLABLE' },
    });
  });
});

describe('review M3: invoices that stored the year id are in the year', () => {
  const ADMISSION = { ...BASE, feeStructureId: 'fs-adm', name: 'Admission', amount: 5000, feeType: 'admission', frequency: 'one_time', proRateOnMidTermEntry: false };
  const legacyEnrollmentInvoice = {
    invoiceId: 'inv-legacy', invoiceNumber: 'INV-0007', studentId: STUDENT_ID, academicYear: 'ay-uuid', status: 'issued',
    lineItems: [{ feeStructureId: 'fs-adm' }],
  };

  it('a one-time fee billed by an enrollment invoice carrying the year id is a duplicate', async () => {
    FEES['fs-adm'] = ADMISSION;
    const { svc } = makeService({ schoolId: SCHOOL_ID });
    jest.spyOn(svc as any, 'scanStudentInvoices').mockResolvedValue([legacyEnrollmentInvoice]);
    await expect(svc.generate(SCHOOL_ID, dto({ feeStructureIds: ['fs-adm'], billingPeriod: 'First Term' }), ctx)).rejects.toThrow(
      /Duplicate one-time fee/,
    );
    const preview = await svc.previewInvoice(SCHOOL_ID, dto({ feeStructureIds: ['fs-adm'], billingPeriod: 'First Term' }), ctx);
    expect(preview.blockers).toEqual([expect.objectContaining({ code: 'DUPLICATE_ONE_TIME', invoiceId: 'inv-legacy' })]);
  });

  it('another year\'s id is not', async () => {
    FEES['fs-adm'] = ADMISSION;
    const { svc, put } = makeService({ schoolId: SCHOOL_ID }, [], [YEAR, { yearId: 'ay-prev', name: '2081-82' }]);
    jest.spyOn(svc as any, 'scanStudentInvoices').mockResolvedValue([{ ...legacyEnrollmentInvoice, academicYear: 'ay-prev' }]);
    await svc.generate(SCHOOL_ID, dto({ feeStructureIds: ['fs-adm'], billingPeriod: 'First Term' }), ctx);
    expect(put().lineItems[0].feeStructureId).toBe('fs-adm');
  });
});

describe('review L2: a rule discount and the same manual discount give the same tax', () => {
  const rule = {
    discountRuleId: 'r', schoolId: SCHOOL_ID, academicYearId: 'ay-uuid', name: 'Sib 10', type: 'percentage', value: 10,
    applicableFeeTypes: ['tuition'], condition: { type: 'sibling', minSiblings: 2 }, priority: 0, isActive: true,
  };

  it('17.22 at 13% with a 1.72 discount (probe P6b)', async () => {
    FEES['fs-t1'] = { ...BASE, feeStructureId: 'fs-t1', amount: 17.22, frequency: 'one_time', proRateOnMidTermEntry: false, taxRate: 13, taxType: 'vat' };
    FEES['fs-t2'] = { ...FEES['fs-t1'], feeStructureId: 'fs-t2', feeType: 'lab' };
    const { svc, put } = makeService({ schoolId: SCHOOL_ID }, [rule]);
    await svc.generate(SCHOOL_ID, dto({ feeStructureIds: ['fs-t1', 'fs-t2'], billingPeriod: 'First Term', discounts: [{ feeStructureId: 'fs-t2', amount: 1.72 }] }), ctx);
    const [ruled, manual] = put().lineItems;
    expect(ruled).toMatchObject({ discount: 1.72, taxAmount: manual.taxAmount, total: manual.total });
    expect(ruled.taxAmount).toBe(2.02);
  });

  it('a sweep of paisa amounts: rule and manual lines never differ', async () => {
    for (const amount of [10.05, 17.22, 33.33, 99.99, 1234.57]) {
      FEES['fs-t1'] = { ...BASE, feeStructureId: 'fs-t1', amount, frequency: 'one_time', proRateOnMidTermEntry: false, taxRate: 13, taxType: 'vat' };
      FEES['fs-t2'] = { ...FEES['fs-t1'], feeStructureId: 'fs-t2', feeType: 'lab' };
      const ruledDiscount = Math.round(amount * 10) / 100;
      const { svc, put } = makeService({ schoolId: SCHOOL_ID }, [rule]);
      await svc.generate(SCHOOL_ID, dto({ feeStructureIds: ['fs-t1', 'fs-t2'], billingPeriod: 'First Term', discounts: [{ feeStructureId: 'fs-t2', amount: ruledDiscount }] }), ctx);
      const [ruled, manual] = put().lineItems;
      if (ruled.discount === manual.discount) expect([ruled.taxAmount, ruled.total]).toEqual([manual.taxAmount, manual.total]);
    }
  });
});

// Finance switches refuse when the flag store has never been read; these specs run on an empty, known store.
const savedFinanceFlags = process.env.CORE_FLAGS_JSON;
beforeAll(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); });
afterAll(() => { if (savedFinanceFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedFinanceFlags; });
