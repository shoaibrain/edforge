/**
 * `InvoicesService` — what a bulk run reports about each student.
 *
 *   - `bulkPreview.duplicates` names each student already billed for the
 *     period, with the invoice that bills them, from the same check that
 *     produces `duplicateCount`.
 *   - the sync `generateBulk` response lists every draft it created
 *     (`invoiceIds`, for "Issue all N") and every student it passed over
 *     (`skippedStudents`, with the reason).
 *   - a grade whose students cannot be read fails the request instead of
 *     silently dropping out of a `selectionMode: 'grades'` batch.
 *
 * Harness mirrors invoices.service.bulkGradeApplicability.spec.ts.
 */

import { ConflictException, Logger, ServiceUnavailableException, NotFoundException } from '@nestjs/common';
import { InvoicesService } from './invoices.service';
import type { InvoiceStatus } from '@aibrains/shared-types';

const SCHOOL_ID = 'school-uuid';
const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';
const S3 = '33333333-3333-4333-8333-333333333333';
const S4 = '44444444-4444-4444-8444-444444444444';

const ctx = {
  tenantId: 'tenant-uuid',
  userId: 'user-1',
  jwtToken: 'jwt',
  role: 'TenantAdmin',
  schoolId: SCHOOL_ID,
} as any;

const FEE_ALL_GRADES = {
  feeStructureId: 'fs-tuition',
  name: 'Tuition',
  amount: 1000,
  quantity: 1,
  feeType: 'tuition',
  frequency: 'term',
  gradeLevels: [],
  taxRate: 0,
  taxType: 'none',
  version: 1,
};
const FEE_GRADE_2 = { ...FEE_ALL_GRADES, feeStructureId: 'fs-g2', gradeLevels: ['2'] };

function buildService(opts: { fees?: any[]; grades?: Record<string, string> } = {}) {
  const fees = opts.fees ?? [FEE_ALL_GRADES];
  const grades = opts.grades ?? { [S1]: '2', [S2]: '2', [S3]: '2', [S4]: '2' };
  const identityClient = {
    getStudentInfo: jest.fn(async (studentId: string) => ({ studentId, gradeLevel: grades[studentId] })),
    getSchoolName: jest.fn().mockResolvedValue('Test School'),
    getStudentIdsByGrade: jest.fn().mockResolvedValue([]),
    getStudentGradesBySchool: jest.fn(async () => new Map(Object.entries(grades))),
  };
  const service = new InvoicesService(
    {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue(null),
      query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
      queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    } as any,
    {} as any,
    identityClient as any,
    { getCurrency: jest.fn().mockResolvedValue('NPR') } as any,
    {} as any,
    {
      getFeeFamilies: jest.fn().mockResolvedValue(new Map()),
      getByIds: jest.fn(async (_s: string, ids: string[]) => fees.filter(f => ids.includes(f.feeStructureId))),
    } as any,
    { list: jest.fn().mockResolvedValue({ items: [], hasMore: false }) } as any,
    { optimize: jest.fn(async (u: any) => u) } as any,
  );
  return { service, identityClient };
}

/** Existing invoices by student: the bulk duplicate check's answer. */
function stubDuplicates(
  service: InvoicesService,
  byStudent: Record<string, { invoiceId: string; invoiceNumber: string; status: InvoiceStatus }>,
) {
  return jest
    .spyOn(service, 'findBulkDuplicate')
    .mockImplementation(async (_schoolId, studentId) => byStudent[studentId] ?? null);
}

const bulkDto = (studentIds: string[], extra: Record<string, unknown> = {}) => ({
  selectionMode: 'students' as const,
  studentIds,
  feeStructureIds: ['fs-tuition'],
  academicYear: '2083',
  billingPeriod: 'First Term',
  dueDate: '2026-12-01',
  ...extra,
});

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('InvoicesService.bulkPreview — duplicates', () => {
  it('names each already-billed student with the invoice that bills them and its status; the count is the list length', async () => {
    const { service } = buildService();
    const findSpy = stubDuplicates(service, {
      [S1]: { invoiceId: 'inv-a', invoiceNumber: 'INV-0001', status: 'draft' },
      [S3]: { invoiceId: 'inv-c', invoiceNumber: 'INV-0003', status: 'partially_paid' },
    });

    const res = await service.bulkPreview(SCHOOL_ID, bulkDto([S1, S2, S3]), ctx);

    expect(res.duplicates).toEqual([
      { studentId: S1, invoiceId: 'inv-a', invoiceNumber: 'INV-0001', status: 'draft' },
      { studentId: S3, invoiceId: 'inv-c', invoiceNumber: 'INV-0003', status: 'partially_paid' },
    ]);
    expect(res.duplicateCount).toBe(2);
    expect(res.eligibleCount).toBe(1);
    // The check is asked about the student's applicable fees and the requested period.
    expect(findSpy).toHaveBeenCalledWith(
      SCHOOL_ID,
      S1,
      [expect.objectContaining({ feeStructureId: 'fs-tuition' })],
      expect.objectContaining({ billingPeriod: 'First Term' }),
      ctx,
      expect.any(Map),
      undefined,
    );
  });

  it('a student whose check fails is in neither the list nor the count', async () => {
    const { service } = buildService();
    jest.spyOn(service, 'findBulkDuplicate').mockImplementation(async (_schoolId, studentId) => {
      if (studentId === S2) throw new Error('scan failed');
      return studentId === S1 ? { invoiceId: 'inv-a', invoiceNumber: 'INV-0001', status: 'issued' } : null;
    });

    const res = await service.bulkPreview(SCHOOL_ID, bulkDto([S1, S2, S3]), ctx);

    expect(res.duplicates).toEqual([{ studentId: S1, invoiceId: 'inv-a', invoiceNumber: 'INV-0001', status: 'issued' }]);
    expect(res.duplicateCount).toBe(1);
  });

  it('no fees requested → empty list and zero, with no checks made', async () => {
    const { service } = buildService();
    const findSpy = stubDuplicates(service, {});

    const res = await service.bulkPreview(SCHOOL_ID, { ...bulkDto([S1]), feeStructureIds: [] }, ctx);

    expect(res.duplicates).toEqual([]);
    expect(res.duplicateCount).toBe(0);
    expect(findSpy).not.toHaveBeenCalled();
  });
});

describe('InvoicesService.generateBulk (sync) — invoiceIds + skippedStudents', () => {
  it('lists each created draft and each skip with its reason', async () => {
    const { service } = buildService({
      fees: [FEE_GRADE_2],
      grades: { [S1]: '2', [S2]: '2', [S3]: '9', [S4]: '2' },
    });
    stubDuplicates(service, { [S2]: { invoiceId: 'inv-existing', invoiceNumber: 'INV-0002', status: 'issued' } });
    jest.spyOn(service, 'generate').mockImplementation(async (_s, dto) => {
      if (dto.studentId === S4) {
        throw new ConflictException({
          code: 'AGREEMENT_ACTIVE',
          message: 'This agreement already priced an invoice this term; agreements bill once per term.',
          existingInvoiceId: 'inv-agreement',
          existingInvoiceNumber: 'INV-0009',
        });
      }
      return { id: `inv-${dto.studentId}` } as any;
    });

    const res = await service.generateBulk(
      SCHOOL_ID,
      bulkDto([S1, S2, S3, S4], { feeStructureIds: ['fs-g2'] }),
      ctx,
    );

    expect(res.invoiceIds).toEqual([`inv-${S1}`]);
    expect(res.skippedStudents).toEqual([
      { studentId: S2, reason: 'duplicate', invoiceId: 'inv-existing' },
      { studentId: S3, reason: 'no_applicable_fees' },
      { studentId: S4, reason: 'agreement_blocked', invoiceId: 'inv-agreement' },
    ]);
    // An agreement-blocked student is a skip, as preview reports it — not an error.
    expect(res).toMatchObject({ generated: 1, skipped: 3, errors: [], resolvedStudentCount: 4 });
  });

  it('a student of another school is a student_not_in_school skip (F-19, FIN-1.13)', async () => {
    const { service } = buildService();
    stubDuplicates(service, {});
    jest.spyOn(service, 'generate').mockImplementation(async (_s, dto) => {
      if (dto.studentId === S2) {
        throw new NotFoundException({ code: 'STUDENT_NOT_IN_SCHOOL', message: 'not a student of this school' });
      }
      return { id: `inv-${dto.studentId}` } as any;
    });

    const res = await service.generateBulk(SCHOOL_ID, bulkDto([S1, S2]), ctx);

    expect(res.invoiceIds).toEqual([`inv-${S1}`]);
    expect(res.skippedStudents).toEqual([{ studentId: S2, reason: 'student_not_in_school' }]);
    expect(res.errors).toEqual([]);
  });

  it('any other generation error stays an error and is in neither list', async () => {
    const { service } = buildService();
    stubDuplicates(service, {});
    jest.spyOn(service, 'generate').mockImplementation(async (_s, dto) => {
      if (dto.studentId === S2) throw new ConflictException('An active invoice already covers these fees');
      return { id: `inv-${dto.studentId}` } as any;
    });

    const res = await service.generateBulk(SCHOOL_ID, bulkDto([S1, S2]), ctx);

    expect(res.invoiceIds).toEqual([`inv-${S1}`]);
    expect(res.skippedStudents).toEqual([]);
    expect(res.errors).toEqual([{ studentId: S2, reason: 'An active invoice already covers these fees' }]);
  });

  it('skipZeroTotal with a zero total skips every student as zero_total', async () => {
    const { service } = buildService({ fees: [{ ...FEE_ALL_GRADES, amount: 0 }] });
    const generateSpy = jest.spyOn(service, 'generate');

    const res = await service.generateBulk(SCHOOL_ID, bulkDto([S1, S2], { skipZeroTotal: true }), ctx);

    expect(generateSpy).not.toHaveBeenCalled();
    expect(res.invoiceIds).toEqual([]);
    expect(res.skippedStudents).toEqual([
      { studentId: S1, reason: 'zero_total' },
      { studentId: S2, reason: 'zero_total' },
    ]);
    expect(res.skipped).toBe(2);
  });
});

describe("selectionMode 'grades' — a roster that cannot be read fails the request", () => {
  const unavailable = () =>
    new ServiceUnavailableException({
      code: 'STUDENT_ROSTER_UNAVAILABLE',
      message: 'Could not load the students in grades 4, 5 from the academics service',
    });

  it('preview fails rather than reporting a batch without the grades', async () => {
    const { service, identityClient } = buildService();
    identityClient.getStudentIdsByGrade.mockRejectedValue(unavailable());

    await expect(
      service.bulkPreview(SCHOOL_ID, { selectionMode: 'grades', gradeLevels: ['4', '5'], feeStructureIds: [] }, ctx),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    // Both grades are one roster read.
    expect(identityClient.getStudentIdsByGrade).toHaveBeenCalledTimes(1);
    expect(identityClient.getStudentIdsByGrade).toHaveBeenCalledWith(SCHOOL_ID, ['4', '5'], ctx);
  });

  it('generate fails before billing anyone', async () => {
    const { service, identityClient } = buildService();
    identityClient.getStudentIdsByGrade.mockRejectedValue(unavailable());
    const generateSpy = jest.spyOn(service, 'generate');

    await expect(
      service.generateBulk(
        SCHOOL_ID,
        { ...bulkDto([]), selectionMode: 'grades', studentIds: undefined, gradeLevels: ['4', '5'] },
        ctx,
      ),
    ).rejects.toMatchObject({ response: expect.objectContaining({ code: 'STUDENT_ROSTER_UNAVAILABLE' }) });
    expect(generateSpy).not.toHaveBeenCalled();
  });
});

describe("selectionMode 'grades' — the batch is the grades' active students", () => {
  it('reads every requested grade in one call and dedupes the result', async () => {
    const { service, identityClient } = buildService();
    identityClient.getStudentIdsByGrade.mockResolvedValue([S1, S2, S1]);

    const ids = await service.resolveStudentIdsForBulkGenerate(
      SCHOOL_ID, { selectionMode: 'grades', gradeLevels: ['1', '2', '3'] }, ctx,
    );

    expect(ids).toEqual([S1, S2]);
    expect(identityClient.getStudentIdsByGrade).toHaveBeenCalledTimes(1);
    expect(identityClient.getStudentIdsByGrade).toHaveBeenCalledWith(SCHOOL_ID, ['1', '2', '3'], ctx);
  });

  it('the ALL sentinel reads every grade', async () => {
    const { service, identityClient } = buildService();
    identityClient.getStudentIdsByGrade.mockResolvedValue([S3]);

    await service.resolveStudentIdsForBulkGenerate(SCHOOL_ID, { selectionMode: 'grades', gradeLevels: ['ALL'] }, ctx);

    expect(identityClient.getStudentIdsByGrade).toHaveBeenCalledWith(SCHOOL_ID, undefined, ctx);
  });

  it('grades with no active student are a 400', async () => {
    const { service } = buildService();

    await expect(
      service.resolveStudentIdsForBulkGenerate(SCHOOL_ID, { selectionMode: 'grades', gradeLevels: ['9'] }, ctx),
    ).rejects.toThrow(/No active students resolved/);
  });
});

// Finance switches refuse when the flag store has never been read; these specs run on an empty, known store.
const savedFinanceFlags = process.env.CORE_FLAGS_JSON;
beforeAll(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); });
afterAll(() => { if (savedFinanceFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedFinanceFlags; });
