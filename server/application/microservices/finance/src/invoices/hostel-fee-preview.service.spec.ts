/**
 * #2391 — the warden's preview of a boarder's hostel fee for a period is the
 * figure the invoice bills: same stays, same period, same rounding.
 */

import { Logger } from '@nestjs/common';
import { InvoicesService } from './invoices.service';
import { FeeAssignmentResolver } from '../fee-assignments/fee-assignment.resolver';
import { createFeeAssignmentPeriodEntity, createStudentFeeAssignmentEntity } from '../common/entities/student-fee-assignment.entity';
import { buildFeeFamilies } from '../fee-structures/fee-families';
import { financeFlagOn } from '../common/flags/finance-flags';
import { HostelFeePreviewService, coveredRanges } from './hostel-fee-preview.service';

const TENANT_ID = 'tenant-a';
const SCHOOL_ID = 'school-a';
const BOARDER = 'student-boarder';
const OTHER = 'student-other';

const ctx = { tenantId: TENANT_ID, userId: 'user-1', email: 'op@example.test', jwtToken: 'jwt', role: 'TenantAdmin', schoolId: SCHOOL_ID } as any;

const fee = (o: Record<string, unknown>): Record<string, any> => ({
  schoolId: SCHOOL_ID, academicYear: '2083', academicYearId: 'ay-2083', gradeLevels: [], enrollmentTypes: [],
  taxRate: 0, taxType: 'none', frequency: 'monthly', version: 1, isActive: true, autoApplyOnEnrollment: false, effectiveFrom: '2026-04-01', ...o,
});
const HOSTEL = fee({ feeStructureId: 'fs-hostel', name: 'Hostel', feeType: 'hostel', amount: 3100, assignmentMode: 'opt_in', proRateOnMidTermEntry: true });
const HOSTEL_V2 = fee({ feeStructureId: 'fs-hostel-v2', name: 'Hostel', feeType: 'hostel', amount: 6200, assignmentMode: 'opt_in', versionParentId: 'fs-hostel', version: 2 });
const CATALOG: Record<string, any> = Object.fromEntries([HOSTEL, HOSTEL_V2].map(f => [f.feeStructureId, f]));

jest.mock('../common/flags/finance-flags', () => ({
  ...jest.requireActual('../common/flags/finance-flags'),
  financeFlagOn: jest.fn(),
  financeSwitchOn: jest.fn(async () => true),
}));
const flag = financeFlagOn as jest.MockedFunction<typeof financeFlagOn>;

/** A stay the way academics writes it: the live row carries residencyId; closed earlier ones are kept beside it. */
function stay(student: string, from: string, to?: string, extra: Record<string, unknown> = {}) {
  return {
    ...createStudentFeeAssignmentEntity(TENANT_ID, SCHOOL_ID, 'fs-hostel', student, { effectiveFrom: from, effectiveTo: to }, 'user-1', '2026-01-01T00:00:00.000Z'),
    residencyId: 'res-1',
    ...extra,
  };
}
function earlierByHand(student: string, from: string, to: string) {
  const row: any = earlier(student, from, to);
  delete row.residencyId;
  return row;
}
function earlier(student: string, from: string, to: string) {
  return createFeeAssignmentPeriodEntity(TENANT_ID, SCHOOL_ID, 'fs-hostel', student, { effectiveFrom: from, effectiveTo: to, residencyId: 'res-0' }, 'user-1', '2026-01-01T00:00:00.000Z');
}

function harness(opts: { assignments?: Record<string, any>[]; withResolver?: boolean } = {}) {
  const rows = opts.assignments ?? [];
  const grades: Record<string, string> = { [BOARDER]: '2', [OTHER]: '2' };

  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(null),
    putItem: jest.fn().mockResolvedValue(undefined),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    getTableName: jest.fn().mockReturnValue('edforge-finance-test'),
    queryGSI: jest.fn(async () => ({ items: [], hasMore: false })),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) =>
      rows.filter(r => keys.some(k => k.entityKey === r.entityKey)),
    ),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({
      items: rows.filter(r => r.entityKey.startsWith(prefix)),
      hasMore: false,
    })),
  };
  const identityClient = {
    getStudentInfo: jest.fn(async (id: string) =>
      grades[id] ? { studentId: id, firstName: 'Student', lastName: id, gradeLevel: grades[id] } : null,
    ),
    getSchoolName: jest.fn().mockResolvedValue('School'),
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    getAcademicYears: jest.fn().mockResolvedValue([{ yearId: 'ay-2083', name: '2083', startDate: '2026-04-01', endDate: '2027-03-31' }]),
    getTermsForYear: jest.fn().mockResolvedValue([]),
    getStudentEnrollmentForYear: jest.fn(async () => null as any),
    getStudentGradesBySchool: jest.fn(async () => new Map(Object.entries(grades))),
    getStudentDirectoryBySchool: jest.fn(async () => new Map()),
    getStudentIdsByGrade: jest.fn(),
    getEnrollmentTypesForYear: jest.fn(async () => new Map()),
    getStudentEnrollmentType: jest.fn(async () => null),
  };
  const feeStructuresService = {
    getByIds: jest.fn(async (_s: string, ids: string[]) => ids.map(id => CATALOG[id]).filter(Boolean)),
    listActiveForYear: jest.fn(async () => [HOSTEL]),
    getFeeFamilies: jest.fn(async (_s: string, fees: Array<{ feeStructureId: string }>) =>
      buildFeeFamilies(Object.values(CATALOG) as any, fees.map(f => f.feeStructureId)),
    ),
  };
  const agreementResolver = {
    getActiveAgreementForStudent: jest.fn(async (studentId: string) =>
      null,
    ),
  };
  const resolver = new FeeAssignmentResolver(dynamoDBClient as any);

  const service = new InvoicesService(
    dynamoDBClient as any,
    { publishInvoiceGenerated: jest.fn().mockResolvedValue(undefined) } as any,
    identityClient as any,
    { getCurrency: jest.fn().mockResolvedValue('NPR') } as any,
    { nextInvoiceNumber: jest.fn().mockResolvedValue('INV-NEW') } as any,
    feeStructuresService as any,
    {
      getOrCreate: jest.fn(async (_s: string, studentId: string) => ({ accountId: `acct-${studentId}`, studentId })),
      list: jest.fn().mockResolvedValue({ items: [] }),
    } as any,
    { optimize: jest.fn(async (u: unknown) => u) } as any,
    agreementResolver as any,
    { getActiveSiblingCount: jest.fn(async () => 1) } as any,
    undefined,
    opts.withResolver === false ? undefined : resolver,
  );
  jest.spyOn(service, 'listForStudents').mockResolvedValue({ items: [], hasMore: false } as any);

  const written = () =>
    dynamoDBClient.transactWrite.mock.calls.flatMap((c: any[]) =>
      c[1].map((op: any) => op.Put?.Item).filter((item: any) => item?.entityType === 'INVOICE'),
    );
  const billed = () => Object.fromEntries(written().map((e: any) => [e.studentId, e.lineItems.filter((li: any) => !li.isCustom).map((li: any) => li.feeStructureId)]));
  const totals = () => written().map((e: any) => e.grandTotal);

  const listForStudents = service.listForStudents as unknown as jest.Mock;
  const preview = new HostelFeePreviewService(service, feeStructuresService as any, resolver, identityClient as any, { getCurrency: jest.fn().mockResolvedValue('NPR') } as any);
  return { service, preview, listForStudents, dynamoDBClient, identityClient, feeStructuresService, written, billed, totals };
}



const dto = (o: Record<string, unknown> = {}) =>
  ({ studentId: BOARDER, academicYear: '2083', billingPeriod: 'January 2027', feeStructureIds: ['fs-hostel'], dueDate: '2027-01-31', issuedDate: '2027-01-05', ...o }) as any;
const ask = (o: Record<string, unknown> = {}) => ({ studentId: BOARDER, academicYear: '2083', billingPeriod: 'January 2027', ...o });

beforeEach(() => {
  flag.mockResolvedValue(true);
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('hostel fee preview', () => {
  it('a stay from the 22nd previews 10 of 31 days, the same figure the invoice bills', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2027-01-22')] });
    const res = await h.preview.preview(SCHOOL_ID, ask(), ctx);
    expect(res).toEqual({
      studentId: BOARDER, academicYear: '2083', billingPeriod: 'January 2027', currency: 'NPR', total: 1000,
      items: [{
        feeStructureId: 'fs-hostel', feeName: 'Hostel', frequency: 'monthly', period: { start: '2027-01-01', end: '2027-01-31' },
        periodDays: 31, coveredDays: 10, stays: [{ from: '2027-01-22', to: '2027-01-31' }],
        feeAmount: 3100, amount: 1000, discount: 2100, billedOn: null,
      }],
    });
    await h.service.generate(SCHOOL_ID, dto(), ctx);
    expect(h.totals()).toEqual([res.total]);
  });

  it('a 100.00 monthly fee and a stay from the 22nd of a 31-day month previews 32.26, as the invoice bills', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2027-01-22')] });
    const cheap = { ...HOSTEL, amount: 100 };
    h.feeStructuresService.listActiveForYear.mockResolvedValue([cheap]);
    h.feeStructuresService.getByIds.mockResolvedValue([cheap]);
    const res = await h.preview.preview(SCHOOL_ID, ask(), ctx);
    expect(res.items[0]).toMatchObject({ amount: 32.26, discount: 67.74 });
    await h.service.generate(SCHOOL_ID, dto(), ctx);
    expect(h.totals()).toEqual([32.26]);
  });

  it('a returning boarder: both stays are listed and the sum agrees with the invoice', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2027-01-21', undefined, { earlierPeriods: true }), earlier(BOARDER, '2026-06-01', '2027-01-10')] });
    const res = await h.preview.preview(SCHOOL_ID, ask(), ctx);
    expect(res.items[0]).toMatchObject({ coveredDays: 21, amount: 2100, stays: [{ from: '2027-01-01', to: '2027-01-10' }, { from: '2027-01-21', to: '2027-01-31' }] });
    await h.service.generate(SCHOOL_ID, dto(), ctx);
    expect(h.totals()).toEqual([res.total]);
  });

  it('a stay that misses the period previews nothing', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2027-02-01')] });
    await expect(h.preview.preview(SCHOOL_ID, ask(), ctx)).resolves.toMatchObject({ items: [], total: 0 });
  });

  it('names the live invoice that already bills the fee for the period', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2027-01-22')] });
    h.listForStudents.mockResolvedValue({ hasMore: false, items: [
      { id: 'inv-cancelled', invoiceNumber: 'INV-1', status: 'cancelled', billingPeriod: 'January 2027', lineItems: [{ feeStructureId: 'fs-hostel' }] },
      { id: 'inv-other-month', invoiceNumber: 'INV-2', status: 'issued', billingPeriod: 'February 2027', lineItems: [{ feeStructureId: 'fs-hostel' }] },
      { id: 'inv-live', invoiceNumber: 'INV-3', status: 'issued', billingPeriod: 'january 2027', lineItems: [{ feeStructureId: 'fs-hostel-v2' }] },
    ] });
    const res = await h.preview.preview(SCHOOL_ID, ask(), ctx);
    expect(res.items[0].billedOn).toEqual({ invoiceId: 'inv-live', invoiceNumber: 'INV-3' });
  });

  it('the switch off is a 409, never a full-fee figure', async () => {
    flag.mockResolvedValue(false);
    const h = harness({ assignments: [stay(BOARDER, '2027-01-22')] });
    await expect(h.preview.preview(SCHOOL_ID, ask(), ctx)).rejects.toMatchObject({ response: expect.objectContaining({ code: 'HOSTEL_PRORATION_DISABLED' }) });
  });

  it('a period that names no days, or an unknown year, is a 422', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2027-01-22')] });
    await expect(h.preview.preview(SCHOOL_ID, ask({ billingPeriod: 'Whenever' }), ctx)).rejects.toMatchObject({ status: 422, response: expect.objectContaining({ code: 'BILLING_PERIOD_UNKNOWN' }) });
    await expect(h.preview.preview(SCHOOL_ID, ask({ academicYear: '1999' }), ctx)).rejects.toMatchObject({ status: 422 });
  });

  it('a failed read of the years is a 503', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2027-01-22')] });
    h.identityClient.getAcademicYears.mockResolvedValue(null as any);
    await expect(h.preview.preview(SCHOOL_ID, ask(), ctx)).rejects.toMatchObject({ status: 503 });
  });

  it('a school with no hostel fee previews nothing', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2027-01-22')] });
    h.feeStructuresService.listActiveForYear.mockResolvedValue([]);
    await expect(h.preview.preview(SCHOOL_ID, ask(), ctx)).resolves.toMatchObject({ items: [], total: 0 });
  });
});

describe('coveredRanges', () => {
  const jan = { start: '2027-01-01', end: '2027-01-31' };
  it('clips to the period and joins touching or overlapping stays', () => {
    expect(coveredRanges(jan, [{ from: '2026-12-01', to: '2027-01-05' }, { from: '2027-01-06', to: '2027-01-09' }, { from: '2027-01-20' }, { from: '2027-01-25', to: '2027-01-27' }]))
      .toEqual([{ from: '2027-01-01', to: '2027-01-09' }, { from: '2027-01-20', to: '2027-01-31' }]);
    expect(coveredRanges(jan, [{ from: '2027-02-01' }])).toEqual([]);
  });
});
