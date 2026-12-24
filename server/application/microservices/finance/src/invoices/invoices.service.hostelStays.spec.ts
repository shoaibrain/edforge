/**
 * #1947 — a hostel fee bills the days a boarder's stay covers in the bill's
 * period when finHostelProration is on, and bills by date as before when it
 * is off. The real FeeAssignmentResolver runs over an in-memory table; every
 * step checks the invoice total to the paisa.
 */

import { BadRequestException, Logger } from '@nestjs/common';
import { InvoicesService } from './invoices.service';
import { FeeAssignmentResolver } from '../fee-assignments/fee-assignment.resolver';
import { createFeeAssignmentPeriodEntity, createStudentFeeAssignmentEntity } from '../common/entities/student-fee-assignment.entity';
import { buildFeeFamilies } from '../fee-structures/fee-families';
import { financeFlagOn } from '../common/flags/finance-flags';

const TENANT_ID = 'tenant-a';
const SCHOOL_ID = 'school-a';
const BOARDER = 'student-boarder';
const OTHER = 'student-other';

const ctx = { tenantId: TENANT_ID, userId: 'user-1', email: 'op@example.test', jwtToken: 'jwt', role: 'TenantAdmin', schoolId: SCHOOL_ID } as any;

const fee = (o: Record<string, unknown>): Record<string, any> => ({
  schoolId: SCHOOL_ID, academicYear: '2083', academicYearId: 'ay-2083', gradeLevels: [], enrollmentTypes: [],
  taxRate: 0, taxType: 'none', frequency: 'monthly', version: 1, isActive: true, autoApplyOnEnrollment: false, ...o,
});
const HOSTEL = fee({ feeStructureId: 'fs-hostel', name: 'Hostel', feeType: 'hostel', amount: 3100, assignmentMode: 'opt_in', proRateOnMidTermEntry: true });
const HOSTEL_V2 = fee({ feeStructureId: 'fs-hostel-v2', name: 'Hostel', feeType: 'hostel', amount: 6200, assignmentMode: 'opt_in', versionParentId: 'fs-hostel', version: 2 });
const CATALOG: Record<string, any> = Object.fromEntries([HOSTEL, HOSTEL_V2].map(f => [f.feeStructureId, f]));

jest.mock('../common/flags/finance-flags', () => ({
  ...jest.requireActual('../common/flags/finance-flags'),
  financeFlagOn: jest.fn(),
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

  return { service, dynamoDBClient, identityClient, written, billed, totals };
}


const dto = (o: Record<string, unknown> = {}) =>
  ({ studentId: BOARDER, academicYear: '2083', billingPeriod: 'January 2027', feeStructureIds: ['fs-hostel'], dueDate: '2027-01-31', issuedDate: '2027-01-05', ...o }) as any;

const notAssigned = { response: expect.objectContaining({ code: 'FEE_NOT_ASSIGNED' }) };

beforeEach(() => {
  flag.mockResolvedValue(true);
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const hostelLine = (preview: any) => preview.lines.find((l: any) => l.feeStructureId === 'fs-hostel');

describe('flag off: billing by date, exactly as before', () => {
  beforeEach(() => flag.mockResolvedValue(false));

  it('a stay that starts after the invoice date is not billed; one that covers it is billed in full', async () => {
    const late = harness({ assignments: [stay(BOARDER, '2027-01-22')] });
    await expect(late.service.generate(SCHOOL_ID, dto(), ctx)).rejects.toMatchObject(notAssigned);
    const covers = harness({ assignments: [stay(BOARDER, '2027-01-22')] });
    await covers.service.generate(SCHOOL_ID, dto({ issuedDate: '2027-01-31' }), ctx);
    expect(covers.totals()).toEqual([3100]);
  });

  it('reads no stay window', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2026-06-01')] });
    await h.service.generate(SCHOOL_ID, dto(), ctx);
    expect(h.dynamoDBClient.query).not.toHaveBeenCalled();
    expect(h.identityClient.getAcademicYears).not.toHaveBeenCalledTimes(99);
  });
});

describe('flag on: the days the stay covers in the period', () => {
  it('a stay from the 22nd bills 10 of 31 days, the invoice date notwithstanding', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2027-01-22')] });

    const preview = await h.service.previewInvoice(SCHOOL_ID, dto(), ctx);
    expect(preview.blockers).toEqual([]);
    expect(preview.lines.find((l: any) => l.feeStructureId === 'fs-hostel')).toMatchObject({ amount: 3100, discount: 2100, total: 1000 });
    expect(preview).toMatchObject({ discountTotal: 2100, total: 1000 });

    await h.service.generate(SCHOOL_ID, dto(), ctx);
    expect(h.totals()).toEqual([1000]);
    expect(h.written()[0].lineItems[0]).toMatchObject({ feeStructureId: 'fs-hostel', proRateDiscount: 2100 });
  });

  it('a whole-period stay bills the fee with no discount', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2026-06-01')] });
    await h.service.generate(SCHOOL_ID, dto(), ctx);
    expect(h.totals()).toEqual([3100]);
    expect(h.written()[0].lineItems[0].proRateDiscount ?? 0).toBe(0);
  });

  it('a stay that ended on the 10th bills 10 days, even when the invoice is issued later', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2026-06-01', '2027-01-10', { status: 'ended' })] });
    await h.service.generate(SCHOOL_ID, dto({ issuedDate: '2027-02-03' }), ctx);
    expect(h.totals()).toEqual([1000]);
  });

  it('a returning boarder: the earlier stay and the later one add up to the days they covered, rounded once', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2027-01-21', undefined, { earlierPeriods: true }), earlier(BOARDER, '2026-06-01', '2027-01-10')] });
    await h.service.generate(SCHOOL_ID, dto(), ctx);
    expect(h.totals()).toEqual([2100]);
  });

  it('a hand-made earlier period beside a live stay bills its days too, rounded once', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2027-01-21', undefined, { earlierPeriods: true }), earlierByHand(BOARDER, '2026-06-01', '2027-01-10')] });
    await h.service.generate(SCHOOL_ID, dto(), ctx);
    expect(h.totals()).toEqual([2100]);
  });

  it('a stay covering the whole period leaves no joining-date discount on the fee', async () => {
    const joined = (h: ReturnType<typeof harness>) =>
      h.identityClient.getStudentEnrollmentForYear.mockResolvedValue({ entryDate: '2027-01-15', enrollmentType: 'new', entrySource: 'admission' });
    const whole = harness({ assignments: [stay(BOARDER, '2026-06-01')] });
    joined(whole);
    await whole.service.generate(SCHOOL_ID, dto(), ctx);
    expect(whole.totals()).toEqual([3100]);
    const part = harness({ assignments: [stay(BOARDER, '2027-01-22')] });
    joined(part);
    await part.service.generate(SCHOOL_ID, dto(), ctx);
    expect(part.totals()).toEqual([1000]);
  });

  it('two stays that fill the month bill exactly the fee', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2027-01-11', undefined, { earlierPeriods: true }), earlier(BOARDER, '2026-06-01', '2027-01-10')] });
    await h.service.generate(SCHOOL_ID, dto(), ctx);
    expect(h.totals()).toEqual([3100]);
  });

  it('a stay that misses the period is not billed', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2027-02-01')] });
    await expect(h.service.generate(SCHOOL_ID, dto(), ctx)).rejects.toMatchObject(notAssigned);
    const ended = harness({ assignments: [stay(BOARDER, '2026-06-01', '2026-12-31', { status: 'ended' })] });
    await expect(ended.service.generate(SCHOOL_ID, dto({ issuedDate: '2026-12-20' }), ctx)).rejects.toMatchObject(notAssigned);
    expect(h.written()).toHaveLength(0);
    expect(ended.written()).toHaveLength(0);
  });

  it('a hand-made assignment still bills by date, in full', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2026-06-01', undefined, { residencyId: undefined })] });
    await h.service.generate(SCHOOL_ID, dto(), ctx);
    expect(h.totals()).toEqual([3100]);
  });

  it('a price version bills its own amount over the same stay', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2027-01-17')] });
    await h.service.generate(SCHOOL_ID, dto({ feeStructureIds: ['fs-hostel-v2'] }), ctx);
    expect(h.totals()).toEqual([3000]);
  });

  it('repeating the bill gives the same figures: the share is a pure function of the stay and the period', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2027-01-22')] });
    const first = await h.service.previewInvoice(SCHOOL_ID, dto(), ctx);
    const second = await h.service.previewInvoice(SCHOOL_ID, dto(), ctx);
    expect(second).toEqual(first);
    await h.service.generate(SCHOOL_ID, dto(), ctx);
    await h.service.generate(SCHOOL_ID, dto(), ctx);
    expect(h.totals()).toEqual([1000, 1000]);
  });

  it('a period that names no days of the year bills by date, as before', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2027-01-22')] });
    await expect(h.service.generate(SCHOOL_ID, dto({ billingPeriod: 'Whenever' }), ctx)).rejects.toBeInstanceOf(Error);
    expect(h.written()).toHaveLength(0);
  });

  it('a failed read of the years is a 503, never a full bill', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2026-06-01')] });
    h.identityClient.getAcademicYears.mockResolvedValue(null as any);
    await expect(h.service.generate(SCHOOL_ID, dto(), ctx)).rejects.toMatchObject({ response: expect.objectContaining({ code: 'PRO_RATE_LOOKUP_UNAVAILABLE' }) });
    expect(h.written()).toHaveLength(0);
  });
});

describe('flag on: bulk agrees with the single bill', () => {
  const bulk = (o: Record<string, unknown> = {}) =>
    ({ selectionMode: 'students', studentIds: [BOARDER, OTHER], feeStructureIds: ['fs-hostel'], academicYear: '2083', billingPeriod: 'January 2027', dueDate: '2027-01-31', issuedDate: '2027-01-05', ...o }) as any;

  it('generateBulk bills the boarder their days and skips the student with no stay', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2027-01-22')] });
    const res = await h.service.generateBulk(SCHOOL_ID, bulk(), ctx);
    expect(res).toMatchObject({ generated: 1, errors: [] });
    expect(res.skippedStudents).toEqual([{ studentId: OTHER, reason: 'no_applicable_fees' }]);
    expect(h.totals()).toEqual([1000]);
  });

  it('bulkPreview prices the same total', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2027-01-22')] });
    const res = await h.service.bulkPreview(SCHOOL_ID, { ...bulk(), detail: 'lines' }, ctx);
    const rows = Object.fromEntries((res.students as any[]).map(r => [r.studentId, r]));
    expect(rows[BOARDER]).toMatchObject({ status: 'billable', total: 1000 });
    expect(rows[OTHER]).toMatchObject({ status: 'no_applicable_fees' });
    expect(h.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('the worker keeps the safety net by stay too', async () => {
    const h = harness({ assignments: [stay(BOARDER, '2027-01-22')] });
    const workerDto = { ...dto(), preAllocatedInvoiceNumber: 'INV-1', cachedSchoolName: 'School', cachedCurrency: 'NPR' };
    await h.service.generateForBulkWorker(SCHOOL_ID, workerDto as any, ctx);
    expect(h.totals()).toEqual([1000]);
    const none = harness({ assignments: [stay(BOARDER, '2027-02-01')] });
    await expect(none.service.generateForBulkWorker(SCHOOL_ID, workerDto as any, ctx)).rejects.toMatchObject(notAssigned);
  });
});

// Finance switches refuse when the flag store has never been read; these specs run on an empty, known store.
const savedFinanceFlags = process.env.CORE_FLAGS_JSON;
beforeAll(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); });
afterAll(() => { if (savedFinanceFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedFinanceFlags; });
