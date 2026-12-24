/**
 * #1589 — opt-in fee structures bill only students with a StudentFeeAssignment
 * covering the billing date; grade fees bill as before. Every invoicing path
 * runs through the same rule:
 *   - previewInvoice / generate refuse an unassigned opt-in fee
 *     (FEE_NOT_ASSIGNED), with or without the grade override;
 *   - bulkPreview / generateBulk drop it per student, and a student left
 *     with nothing is no_applicable_fees;
 *   - generateForBulkWorker keeps the same safety net;
 *   - getBillableFees reports it as not_assigned;
 *   - an active Billing Agreement still suppresses an assigned opt-in fee.
 *
 * The real FeeAssignmentResolver runs over an in-memory table.
 */

import { BadRequestException, Logger } from '@nestjs/common';
import { InvoicesService } from './invoices.service';
import { FeeAssignmentResolver } from '../fee-assignments/fee-assignment.resolver';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { createStudentFeeAssignmentEntity } from '../common/entities/student-fee-assignment.entity';
import { buildFeeFamilies } from '../fee-structures/fee-families';

const TENANT_ID = 'tenant-a';
const SCHOOL_ID = 'school-a';
const ASSIGNED = 'student-assigned';
const UNASSIGNED = 'student-unassigned';
const ON_AGREEMENT = 'student-agreement';

const ctx = { tenantId: TENANT_ID, userId: 'user-1', email: 'op@example.test', jwtToken: 'jwt', role: 'TenantAdmin', schoolId: SCHOOL_ID } as any;

const fee = (o: Record<string, unknown>): Record<string, any> => ({
  schoolId: SCHOOL_ID,
  academicYear: '2083',
  academicYearId: 'ay-2083',
  gradeLevels: [],
  enrollmentTypes: [],
  taxRate: 0,
  taxType: 'none',
  frequency: 'term',
  version: 1,
  isActive: true,
  autoApplyOnEnrollment: false,
  ...o,
});
const TUITION = fee({ feeStructureId: 'fs-tuition', name: 'Tuition', feeType: 'tuition', amount: 1000 });
const BUS = fee({ feeStructureId: 'fs-bus', name: 'Bus Route A', feeType: 'transport', amount: 400, assignmentMode: 'opt_in' });
const HOSTEL = fee({ feeStructureId: 'fs-hostel', name: 'Hostel', feeType: 'hostel', amount: 900, assignmentMode: 'opt_in' });
/** A later price version of the bus fee: its assignments are stored on the chain root. */
const BUS_V2 = fee({ feeStructureId: 'fs-bus-v2', name: 'Bus Route B', feeType: 'transport', amount: 450, assignmentMode: 'opt_in', versionParentId: 'fs-bus', version: 2 });
const CATALOG: Record<string, any> = Object.fromEntries([TUITION, BUS, HOSTEL, BUS_V2].map(f => [f.feeStructureId, f]));

const AGREEMENT = {
  agreementId: 'agr-1',
  schoolId: SCHOOL_ID,
  title: 'Family agreement',
  studentIds: [ON_AGREEMENT],
  agreementType: 'fixed_total',
  coveredFeeTypes: ['transport'],
  terms: { agreementType: 'fixed_total', totalAmount: 250, allocation: [{ studentId: ON_AGREEMENT, amount: 250 }] },
  status: 'active',
  effectiveFrom: '2020-01-01',
  effectiveTo: '2099-12-31',
  isActive: true,
  version: 1,
};

function assignment(chainId: string, studentId: string, effectiveFrom = '2020-01-01', effectiveTo?: string, extra: Record<string, unknown> = {}) {
  return {
    ...createStudentFeeAssignmentEntity(TENANT_ID, SCHOOL_ID, chainId, studentId, { effectiveFrom, effectiveTo }, 'user-1', '2026-01-01T00:00:00.000Z'),
    ...extra,
  };
}

function harness(opts: { assignments?: Record<string, any>[]; withResolver?: boolean } = {}) {
  const rows = opts.assignments ?? [
    assignment('fs-bus', ASSIGNED),
    assignment('fs-bus', ON_AGREEMENT),
  ];
  const grades: Record<string, string> = { [ASSIGNED]: '2', [UNASSIGNED]: '2', [ON_AGREEMENT]: '2' };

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
    getAcademicYears: jest.fn().mockResolvedValue([{ yearId: 'ay-2083', name: '2083' }]),
    getStudentGradesBySchool: jest.fn(async () => new Map(Object.entries(grades))),
    getStudentDirectoryBySchool: jest.fn(async () => new Map()),
    getStudentIdsByGrade: jest.fn(),
    getEnrollmentTypesForYear: jest.fn(async () => new Map()),
    getStudentEnrollmentType: jest.fn(async () => null),
  };
  const feeStructuresService = {
    getByIds: jest.fn(async (_s: string, ids: string[]) => ids.map(id => CATALOG[id]).filter(Boolean)),
    listActiveForYear: jest.fn(async () => [TUITION, BUS, HOSTEL]),
    getFeeFamilies: jest.fn(async (_s: string, fees: Array<{ feeStructureId: string }>) =>
      buildFeeFamilies(Object.values(CATALOG) as any, fees.map(f => f.feeStructureId)),
    ),
  };
  const agreementResolver = {
    getActiveAgreementForStudent: jest.fn(async (studentId: string) =>
      studentId === ON_AGREEMENT ? { agreement: AGREEMENT, allocationForStudent: 250 } : null,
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
  const billed = () =>
    Object.fromEntries(written().map((e: any) => [e.studentId, e.lineItems.filter((li: any) => !li.isCustom).map((li: any) => li.feeStructureId)]));

  return { service, dynamoDBClient, identityClient, written, billed };
}

const dto = (o: Record<string, unknown> = {}) =>
  ({
    studentId: ASSIGNED,
    academicYear: '2083',
    billingPeriod: 'First Term',
    feeStructureIds: ['fs-tuition', 'fs-bus'],
    dueDate: '2026-12-01',
    ...o,
  }) as any;

const notAssigned = { response: expect.objectContaining({ code: 'FEE_NOT_ASSIGNED' }) };

beforeEach(() => {
  delete process.env.BILLING_AGREEMENTS_ENABLED;
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('single invoice — previewInvoice and generate', () => {
  it('bills an opt-in fee to an assigned student, next to the grade fee', async () => {
    const h = harness();

    const preview = await h.service.previewInvoice(SCHOOL_ID, dto(), ctx);

    expect(preview.blockers).toEqual([]);
    expect(preview.lines.map((l: any) => l.feeStructureId)).toEqual(['fs-tuition', 'fs-bus']);
    await h.service.generate(SCHOOL_ID, dto(), ctx);
    expect(h.billed()).toEqual({ [ASSIGNED]: ['fs-tuition', 'fs-bus'] });
  });

  it('refuses an opt-in fee the student is not assigned: a blocker in preview, FEE_NOT_ASSIGNED in generate, nothing written', async () => {
    const h = harness();

    const preview = await h.service.previewInvoice(SCHOOL_ID, dto({ studentId: UNASSIGNED }), ctx);
    expect(preview.blockers).toEqual([
      expect.objectContaining({ code: 'FEE_NOT_ASSIGNED', feeStructureIds: ['fs-bus'] }),
    ]);
    expect(preview.lines.map((l: any) => l.feeStructureId)).toEqual(['fs-tuition']);
    expect(preview.total).toBe(1000);

    const onlyUnassigned = await h.service.previewInvoice(SCHOOL_ID, dto({ studentId: UNASSIGNED, feeStructureIds: ['fs-bus'] }), ctx);
    expect(onlyUnassigned.blockers).toEqual([
      expect.objectContaining({ code: 'FEE_NOT_ASSIGNED', feeStructureIds: ['fs-bus'] }),
    ]);
    expect(onlyUnassigned.lines).toEqual([]);
    expect(onlyUnassigned.total).toBe(0);

    await expect(h.service.generate(SCHOOL_ID, dto({ studentId: UNASSIGNED }), ctx)).rejects.toThrow(BadRequestException);
    await expect(h.service.generate(SCHOOL_ID, dto({ studentId: UNASSIGNED }), ctx)).rejects.toMatchObject(notAssigned);
    expect(h.written()).toHaveLength(0);
  });

  it('the grade override (no gradeLevel) does not reach an opt-in fee; naming the grade refuses it the same way', async () => {
    const h = harness();

    await expect(h.service.generate(SCHOOL_ID, dto({ studentId: UNASSIGNED }), ctx)).rejects.toMatchObject(notAssigned);
    const preview = await h.service.previewInvoice(SCHOOL_ID, dto({ studentId: UNASSIGNED, gradeLevel: '2' }), ctx);
    expect(preview.blockers.map((b: any) => b.code)).toEqual(['FEE_NOT_ASSIGNED']);
  });

  it('a grade fee alone bills exactly as before, and reads no assignment', async () => {
    const h = harness();

    await h.service.generate(SCHOOL_ID, dto({ studentId: UNASSIGNED, feeStructureIds: ['fs-tuition'] }), ctx);

    expect(h.billed()).toEqual({ [UNASSIGNED]: ['fs-tuition'] });
    expect(h.dynamoDBClient.batchGetItems).not.toHaveBeenCalled();
  });

  describe('the assignment must cover the billing date (issuedDate)', () => {
    const windowed = () => harness({ assignments: [assignment('fs-bus', ASSIGNED, '2026-04-14', '2026-07-15')] });
    const at = async (issuedDate: string) =>
      (await windowed().service.previewInvoice(SCHOOL_ID, dto({ issuedDate }), ctx)).blockers.map((b: any) => b.code);

    it.each([
      ['the day before effectiveFrom', '2026-04-13', ['FEE_NOT_ASSIGNED']],
      ['effectiveFrom', '2026-04-14', []],
      ['effectiveTo', '2026-07-15', []],
      ['the day after effectiveTo', '2026-07-16', ['FEE_NOT_ASSIGNED']],
    ])('on %s', async (_label, issuedDate, codes) => {
      expect(await at(issuedDate)).toEqual(codes);
    });

    it('an ended assignment still bills the dates it covered', async () => {
      const h = harness({ assignments: [assignment('fs-bus', ASSIGNED, '2026-04-14', '2026-07-15', { status: 'ended' })] });
      expect((await h.service.previewInvoice(SCHOOL_ID, dto({ issuedDate: '2026-05-01' }), ctx)).blockers).toEqual([]);
    });

    it('a soft-deleted assignment covers nothing', async () => {
      const h = harness({ assignments: [assignment('fs-bus', ASSIGNED, '2020-01-01', undefined, { isActive: false })] });
      await expect(h.service.generate(SCHOOL_ID, dto(), ctx)).rejects.toMatchObject(notAssigned);
    });
  });

  it('an assignment made on a fee covers its later price versions', async () => {
    const h = harness();

    await h.service.generate(SCHOOL_ID, dto({ feeStructureIds: ['fs-bus-v2'] }), ctx);

    expect(h.billed()).toEqual({ [ASSIGNED]: ['fs-bus-v2'] });
  });

  it('without the resolver an opt-in fee is never billed (fails closed)', async () => {
    const h = harness({ withResolver: false });
    await expect(h.service.generate(SCHOOL_ID, dto(), ctx)).rejects.toMatchObject(notAssigned);
  });

  it('an active agreement covering the opt-in fee still suppresses it for an assigned student', async () => {
    const h = harness();

    const preview = await h.service.previewInvoice(SCHOOL_ID, dto({ studentId: ON_AGREEMENT }), ctx);

    expect(preview.blockers).toEqual([]);
    expect(preview.lines.find((l: any) => l.feeStructureId === 'fs-bus')).toMatchObject({ suppressed: true });
    expect(preview.lines.some((l: any) => l.kind === 'agreement')).toBe(true);
    await h.service.generate(SCHOOL_ID, dto({ studentId: ON_AGREEMENT }), ctx);
    const [invoice] = h.written();
    expect(invoice.lineItems.find((li: any) => li.agreementId)?.suppressedFeeStructureIds).toEqual(['fs-bus']);
    expect(invoice.lineItems.map((li: any) => li.feeStructureId)).not.toContain('fs-bus');
  });
});

describe('generateForBulkWorker keeps the safety net', () => {
  const workerDto = (o: Record<string, unknown>) => ({
    ...dto(o),
    preAllocatedInvoiceNumber: 'INV-1',
    cachedSchoolName: 'School',
    cachedCurrency: 'NPR',
  });

  it('refuses an unassigned opt-in fee', async () => {
    const h = harness();
    await expect(
      h.service.generateForBulkWorker(SCHOOL_ID, workerDto({ studentId: UNASSIGNED }) as any, ctx),
    ).rejects.toMatchObject(notAssigned);
  });

  it('trusts the assignments the job already read', async () => {
    const h = harness();
    await h.service.generateForBulkWorker(SCHOOL_ID, workerDto({}) as any, ctx, undefined, undefined, undefined, new Set(['fs-bus']));
    expect(h.dynamoDBClient.batchGetItems).not.toHaveBeenCalled();
    expect(h.billed()).toEqual({ [ASSIGNED]: ['fs-tuition', 'fs-bus'] });
  });
});

describe('bulk — opt-in fees go only to assigned students', () => {
  const bulk = (o: Record<string, unknown> = {}) =>
    ({
      selectionMode: 'students',
      studentIds: [ASSIGNED, UNASSIGNED],
      feeStructureIds: ['fs-tuition', 'fs-bus'],
      academicYear: '2083',
      billingPeriod: 'First Term',
      dueDate: '2026-12-01',
      ...o,
    }) as any;

  it('generateBulk bills the opt-in fee to the assigned student and the grade fee to both', async () => {
    const h = harness();

    const res = await h.service.generateBulk(SCHOOL_ID, bulk(), ctx);

    expect(res).toMatchObject({ generated: 2, skipped: 0, errors: [] });
    expect(h.billed()).toEqual({ [ASSIGNED]: ['fs-tuition', 'fs-bus'], [UNASSIGNED]: ['fs-tuition'] });
    // One prefix read for the run's opt-in fee; no per-student read.
    expect(h.dynamoDBClient.query).toHaveBeenCalledTimes(1);
    expect(h.dynamoDBClient.query.mock.calls[0][2]).toBe(EntityKeyBuilder.feeAssignmentPrefix(SCHOOL_ID, 'fs-bus'));
    expect(h.dynamoDBClient.batchGetItems).not.toHaveBeenCalled();
  });

  it('a student with no assignment to a run of opt-in fees only is skipped as no_applicable_fees', async () => {
    const h = harness();

    const res = await h.service.generateBulk(SCHOOL_ID, bulk({ feeStructureIds: ['fs-bus', 'fs-hostel'] }), ctx);

    expect(res.skippedStudents).toEqual([{ studentId: UNASSIGNED, reason: 'no_applicable_fees' }]);
    expect(h.billed()).toEqual({ [ASSIGNED]: ['fs-bus'] });
  });

  it('bulkPreview counts and prices the same way', async () => {
    const h = harness();

    const res = await h.service.bulkPreview(SCHOOL_ID, { ...bulk({ feeStructureIds: ['fs-bus'] }), detail: 'lines' }, ctx);
    const rows = Object.fromEntries((res.students as any[]).map(r => [r.studentId, r]));

    expect(res).toMatchObject({ eligibleCount: 1, noApplicableFeesCount: 1 });
    expect(rows[ASSIGNED]).toMatchObject({ status: 'billable', total: 400 });
    expect(rows[UNASSIGNED]).toMatchObject({ status: 'no_applicable_fees' });
    expect(h.dynamoDBClient.putItem).not.toHaveBeenCalled();
    expect(h.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('agreement suppression composes on top: the agreement student is billed the agreement line, not the bus fee', async () => {
    const h = harness();

    const res = await h.service.generateBulk(SCHOOL_ID, bulk({ studentIds: [ON_AGREEMENT], feeStructureIds: ['fs-bus'] }), ctx);

    expect(res).toMatchObject({ generated: 1, errors: [] });
    const [invoice] = h.written();
    expect(invoice.lineItems.find((li: any) => li.agreementId)?.suppressedFeeStructureIds).toEqual(['fs-bus']);
  });
});

describe('getBillableFees', () => {
  it('reports an unassigned opt-in fee as not_assigned and an assigned one as applying', async () => {
    const h = harness();

    const unassigned = await h.service.getBillableFees(SCHOOL_ID, UNASSIGNED, { academicYear: '2083' }, ctx);
    const assigned = await h.service.getBillableFees(SCHOOL_ID, ASSIGNED, { academicYear: '2083' }, ctx);

    const byId = (r: any) => Object.fromEntries(r.fees.map((f: any) => [f.feeStructureId, [f.applies, f.notApplicableReason]]));
    expect(byId(unassigned)).toEqual({
      'fs-tuition': [true, undefined],
      'fs-bus': [false, 'not_assigned'],
      'fs-hostel': [false, 'not_assigned'],
    });
    expect(byId(assigned)).toMatchObject({ 'fs-bus': [true, undefined], 'fs-hostel': [false, 'not_assigned'] });
  });
});

// Finance switches refuse when the flag store has never been read; these specs run on an empty, known store.
const savedFinanceFlags = process.env.CORE_FLAGS_JSON;
beforeAll(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); });
afterAll(() => { if (savedFinanceFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedFinanceFlags; });
