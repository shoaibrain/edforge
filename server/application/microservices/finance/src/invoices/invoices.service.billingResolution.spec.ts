import { invoiceEntityToDto } from '../common/mappers/invoice.mapper';
/**
 * InvoicesService — the server decides what each student is billed.
 *
 *   - `previewInvoice` (POST /invoices/preview) is `generate()` as a dry run:
 *     same lines and totals, and the guards generation throws come back as
 *     `blockers`. Nothing is written.
 *   - `getBillableFees` (GET /students/:id/billable-fees) applies the same
 *     rules to the whole catalog: grade, enrollment type, already billed,
 *     billed at enrollment, agreement cover.
 *   - `bulkPreview({ detail: 'lines' })` prices each student through the same
 *     planner and reports the status a bulk run would give them.
 *   - Generation obeys the same rules: enrollment type per student, the
 *     duplicate check on each student's own fees, paid invoices count.
 *
 * One harness for all of it; fixtures are a small Nepali school year.
 */

import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  InvoicesService,
  billedFeeIds,
  findBilledAnnualFees,
  findBilledOneTimeFees,
  findPeriodDuplicate,
  assertNoNegativeAmounts,
} from './invoices.service';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { buildFeeFamilies } from '../fee-structures/fee-families';

const TENANT_ID = 'tenant-uuid';
const SCHOOL_ID = 'school-uuid';
const S1 = '11111111-1111-4111-8111-111111111111'; // grade 2, new admission, has a sibling
const S2 = '22222222-2222-4222-8222-222222222222'; // grade 3, returning
const S3 = '33333333-3333-4333-8333-333333333333'; // grade 2, returning, on an agreement
const S4 = '44444444-4444-4444-8444-444444444444'; // grade 5, transfer

const ctx = { tenantId: TENANT_ID, userId: 'user-1', email: 'op@test.com', jwtToken: 'jwt', role: 'TenantAdmin', schoolId: SCHOOL_ID } as any;

const fee = (o: Record<string, unknown>): Record<string, any> => ({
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
const TUITION = fee({ feeStructureId: 'fs-tuition', name: 'Tuition', feeType: 'tuition', amount: 1000, taxRate: 13, taxType: 'vat' });
const ADMISSION = fee({ feeStructureId: 'fs-admission', name: 'New Admission Fee', feeType: 'admission', amount: 5000, frequency: 'one_time', enrollmentTypes: ['new_admission'] });
const LAB_G2 = fee({ feeStructureId: 'fs-lab-g2', name: 'Grade 2 Lab', feeType: 'lab', amount: 300, gradeLevels: ['2'] });
const UNIFORM = fee({ feeStructureId: 'fs-uniform', name: 'Uniform', feeType: 'uniform', amount: 2000, frequency: 'one_time' });
const ENROL_KIT = fee({ feeStructureId: 'fs-kit', name: 'Enrollment Kit', feeType: 'miscellaneous', amount: 700, frequency: 'annual', autoApplyOnEnrollment: true });
const FREE = fee({ feeStructureId: 'fs-free', name: 'Orientation', feeType: 'miscellaneous', amount: 0 });
const TUITION_2084 = fee({ feeStructureId: 'fs-tuition-2084', name: 'Tuition', feeType: 'tuition', amount: 1100, academicYear: '2084', academicYearId: 'ay-2084' });
const ALL_FEES: Record<string, any> = Object.fromEntries(
  [TUITION, ADMISSION, LAB_G2, UNIFORM, ENROL_KIT, FREE, TUITION_2084].map(f => [f.feeStructureId, f]),
);

const SIBLING_RULE = {
  discountRuleId: 'rule-1',
  schoolId: SCHOOL_ID,
  academicYearId: 'ay-2083',
  name: 'Sibling 10%',
  type: 'percentage',
  value: 10,
  applicableFeeTypes: ['tuition'],
  condition: { type: 'sibling', minSiblings: 2 },
  priority: 0,
  isActive: true,
};

const AGREEMENT = {
  agreementId: 'agr-1',
  schoolId: SCHOOL_ID,
  title: 'Shrestha Family 2083',
  studentIds: [S3],
  agreementType: 'fixed_total',
  coveredFeeTypes: ['tuition'],
  terms: { agreementType: 'fixed_total', totalAmount: 800, allocation: [{ studentId: S3, amount: 800 }] },
  status: 'active',
  effectiveFrom: '2026-01-01',
  effectiveTo: '2027-12-31',
  isActive: true,
  version: 1,
};

type Inv = Record<string, any>;
const invoice = (studentId: string, o: { invoiceId: string; fees: string[] } & Record<string, unknown>): Inv => ({
  invoiceNumber: `INV-${o.invoiceId}`,
  studentId,
  status: 'issued',
  academicYear: '2083',
  lineItems: o.fees.map(feeStructureId => ({ feeStructureId })),
  ...o,
});

function harness(state: {
  invoices?: Record<string, Inv[]>;
  enrollments?: Record<string, string>;
  agreements?: Record<string, unknown>;
  balances?: Record<string, number>;
  /** Fee rows besides ALL_FEES: retired copies, versions. */
  catalog?: Record<string, any>[];
} = {}) {
  const invoices = state.invoices ?? {};
  const catalog: Record<string, any> = {
    ...ALL_FEES,
    ...Object.fromEntries((state.catalog ?? []).map(f => [f.feeStructureId, f])),
  };
  const grades: Record<string, string> = { [S1]: '2', [S2]: '3', [S3]: '2', [S4]: '5' };
  const enrollments = state.enrollments ?? { [S1]: 'new', [S2]: 'returning', [S3]: 'returning', [S4]: 'transfer' };
  const siblingCounts: Record<string, number> = { [S1]: 2 };
  const studentOf = (pk: string) => Object.keys(grades).find(id => pk.includes(id)) ?? '';

  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
      const studentId = Object.keys(state.balances ?? {}).find(id => key === EntityKeyBuilder.billingAccount(SCHOOL_ID, id));
      return studentId ? { balance: state.balances![studentId] } : null;
    }),
    putItem: jest.fn().mockResolvedValue(undefined),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    getTableName: jest.fn().mockReturnValue('edforge-finance-test'),
    queryGSI: jest.fn(async (...args: any[]) => {
      if (args[3] === 'DISCOUNT_RULE') return { items: [SIBLING_RULE], hasMore: false };
      if (args[1] === 'GSI2' && args[3] === 'INVOICE') return { items: invoices[studentOf(args[2])] ?? [], hasMore: false };
      return { items: [], hasMore: false };
    }),
  };
  const identityClient = {
    getStudentInfo: jest.fn(async (id: string) =>
      grades[id] ? { studentId: id, firstName: 'Student', lastName: id.slice(0, 2), gradeLevel: grades[id] } : null,
    ),
    getSchoolName: jest.fn().mockResolvedValue('Saraswati School'),
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    getAcademicYears: jest.fn().mockResolvedValue([{ yearId: 'ay-2083', name: '2083' }]),
    getStudentGradesBySchool: jest.fn(async () => new Map(Object.entries(grades))),
    getStudentDirectoryBySchool: jest.fn(async () =>
      new Map([
        [S1, { fullName: 'Aarav Sharma', gradeLevel: '2', studentNumber: 'STU-001' }],
        [S2, { fullName: 'Bina Thapa', gradeLevel: '3' }],
      ]),
    ),
    getStudentIdsByGrade: jest.fn(),
    getEnrollmentTypesForYear: jest.fn(async () => new Map(Object.entries(enrollments))),
    getStudentEnrollmentType: jest.fn(async (_s: string, _y: string, id: string) => enrollments[id] ?? null),
  };
  const sequenceService = { nextInvoiceNumber: jest.fn().mockResolvedValue('INV-NEW') };
  const studentAccountsService = {
    getOrCreate: jest.fn(async (_s: string, studentId: string) => ({ accountId: `acct-${studentId}`, studentId })),
    list: jest.fn().mockResolvedValue({ items: [] }),
  };
  const feeStructuresService = {
    getByIds: jest.fn(async (_s: string, ids: string[]) => ids.map(id => catalog[id]).filter(Boolean)),
    listActiveForYear: jest.fn(async (_s: string, year: string) =>
      Object.values(catalog).filter(f => f.academicYear === year && f.isActive),
    ),
    getFeeFamilies: jest.fn(async (_s: string, fees: Array<{ feeStructureId: string; academicYear: string }>) => {
      const years = new Set(fees.map(f => f.academicYear));
      return buildFeeFamilies(
        Object.values(catalog).filter(f => years.has(f.academicYear)).map(f => ({ schoolId: SCHOOL_ID, ...f })) as any,
        fees.map(f => f.feeStructureId),
      );
    }),
  };
  const agreementResolver = {
    getActiveAgreementForStudent: jest.fn(async (studentId: string) =>
      state.agreements?.[studentId] ? { agreement: state.agreements[studentId], allocationForStudent: 800 } : null,
    ),
  };
  const siblingCountResolver = {
    getActiveSiblingCount: jest.fn(async (studentId: string) => siblingCounts[studentId] ?? 1),
  };

  const service = new InvoicesService(
    dynamoDBClient as any,
    { publishInvoiceGenerated: jest.fn().mockResolvedValue(undefined) } as any,
    identityClient as any,
    { getCurrency: jest.fn().mockResolvedValue('NPR') } as any,
    sequenceService as any,
    feeStructuresService as any,
    studentAccountsService as any,
    { optimize: jest.fn(async (u: unknown) => u) } as any,
    agreementResolver as any,
    siblingCountResolver as any,
  );
  // Served from the same fixtures as the GSI2 scan.
  jest.spyOn(service, 'listForStudents').mockImplementation(async (_s, ids, _c, opts = {}) => ({
    items: ids
      .flatMap(id => invoices[id] ?? [])
      .filter(inv => !opts.academicYear || inv.academicYear === opts.academicYear)
      .map(inv => ({ ...inv, id: inv.invoiceId })) as any,
    hasMore: false,
  }));

  /** The invoice entities generation wrote, in order. */
  const written = () => [
    ...dynamoDBClient.putItem.mock.calls.map((c: any[]) => c[1]),
    ...dynamoDBClient.transactWrite.mock.calls.flatMap((c: any[]) =>
      c[1].map((op: any) => op.Put?.Item).filter((item: any) => item?.entityType === 'INVOICE'),
    ),
  ];

  return { service, dynamoDBClient, identityClient, sequenceService, studentAccountsService, feeStructuresService, written };
}

const dto = (o: Record<string, unknown> = {}) =>
  ({
    studentId: S1,
    academicYear: '2083',
    billingPeriod: 'First Term',
    feeStructureIds: ['fs-tuition'],
    dueDate: '2026-12-01',
    ...o,
  }) as any;

beforeEach(() => {
  delete process.env.BILLING_AGREEMENTS_ENABLED;
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('duplicate guards', () => {
  const invs = [
    { invoiceId: 'paid', invoiceNumber: 'P', status: 'paid', billingPeriod: 'First Term', lineItems: [{ feeStructureId: 'a' }] },
    { invoiceId: 'gone', invoiceNumber: 'G', status: 'cancelled', billingPeriod: 'Second Term', lineItems: [{ feeStructureId: 'b' }] },
  ];

  it('a paid invoice still bills its period — the same-period guard counts it', () => {
    expect(findPeriodDuplicate(invs, ['a'], 'First Term')?.invoiceId).toBe('paid');
  });

  it('cancelled invoices and other periods are not duplicates', () => {
    expect(findPeriodDuplicate(invs, ['b'], 'Second Term')).toBeUndefined();
    expect(findPeriodDuplicate(invs, ['a'], 'Second Term')).toBeUndefined();
    expect(findPeriodDuplicate(invs, ['c'], 'First Term')).toBeUndefined();
    expect(findPeriodDuplicate(invs, ['a'], undefined)).toBeUndefined();
  });

  it('#1515 follow-up: two spellings of one period are one period when the year resolves them', () => {
    const ranges: Record<string, string> = {
      'first term': '2026-04-14..2026-08-15',
      t1: '2026-04-14..2026-08-15',
      'second term': '2026-08-16..2026-12-15',
      shrawan: '2026-07-17..2026-08-16',
    };
    const rangeOf = (label: string | undefined) => (label ? ranges[label.trim().toLowerCase()] : undefined);
    expect(findPeriodDuplicate(invs, ['a'], 'T1', undefined, undefined, rangeOf)?.invoiceId).toBe('paid');
    // Without the year the labels are compared as text, as before.
    expect(findPeriodDuplicate(invs, ['a'], 'T1')).toBeUndefined();
    // A month inside the billed term is the same days billed again.
    expect(findPeriodDuplicate(invs, ['a'], 'Shrawan', undefined, undefined, rangeOf)?.invoiceId).toBe('paid');
    expect(findPeriodDuplicate(invs, ['a'], 'Second Term', undefined, undefined, rangeOf)).toBeUndefined();
    // A stored range wins over resolving the label again.
    const stored = [{ ...invs[0], billingPeriod: 'Exam round', billingPeriodRange: '2026-04-14..2026-08-15' }];
    expect(findPeriodDuplicate(stored, ['a'], 'T1', undefined, undefined, rangeOf)?.invoiceId).toBe('paid');
  });

  it('any requested fee already billed in the period is a duplicate, not only the whole set', () => {
    const dup = findPeriodDuplicate(invs, ['a', 'c'], 'First Term');
    expect(dup?.invoiceId).toBe('paid');
    expect(billedFeeIds(dup!, ['a', 'c'])).toEqual(['a']);
  });

  it('a period label differing only in spacing, case or digits is the same period (FIN-2.5)', () => {
    const rows = [{ invoiceId: 'lab', status: 'issued', billingPeriod: 'Computer Lab - Shrawan 2082', lineItems: [{ feeStructureId: 'a' }] }];
    for (const label of ['Computer Lab - Shrawan 2082 ', 'computer lab - shrawan 2082', 'Computer  Lab - Shrawan २०८२']) {
      expect(findPeriodDuplicate(rows, ['a'], label)?.invoiceId).toBe('lab');
    }
    expect(findPeriodDuplicate(rows, ['a'], 'Computer Lab - Bhadra 2082')).toBeUndefined();
  });

  it('a stored billingPeriodKey is what is compared, so a legacy label still matches through the fallback', () => {
    const stored = [{ invoiceId: 'k', status: 'issued', billingPeriod: 'First Term ', billingPeriodKey: 'first term', lineItems: [{ feeStructureId: 'a' }] }];
    expect(findPeriodDuplicate(stored, ['a'], 'FIRST TERM')?.invoiceId).toBe('k');
  });

  it('an admission fee billed at enrollment, stamped with the year label, blocks a manual re-bill that year (FIN-2.11)', () => {
    const enrollmentInvoice = [
      { invoiceId: 'enr', academicYear: '2083-84', billingPeriod: 'Enrollment', status: 'issued', lineItems: [{ feeStructureId: 'adm' }] },
    ];
    expect(findBilledOneTimeFees(enrollmentInvoice, ['adm'], '2083-84').get('adm')?.invoiceId).toBe('enr');
    // The id-stamped rows written before were invisible to the label the operator bills under.
    const idStamped = [{ ...enrollmentInvoice[0], academicYear: 'year-uuid' }];
    expect(findBilledOneTimeFees(idStamped, ['adm'], '2083-84').get('adm')).toBeUndefined();
  });

  it('a one-time fee is billed once a year whatever the invoice status', () => {
    const rows = [
      { invoiceId: 'x', academicYear: '2083', status: 'cancelled', lineItems: [{ feeStructureId: 'a' }] },
      { invoiceId: 'y', academicYear: '2082', status: 'paid', lineItems: [{ feeStructureId: 'b' }] },
    ];
    const billed = findBilledOneTimeFees(rows, ['a', 'b'], '2083');
    expect([...billed.entries()].map(([id, inv]) => [id, inv.invoiceId])).toEqual([['a', 'x']]);
  });
});

describe('previewInvoice — generate() as a dry run', () => {
  it('prices like generate (sibling rule, manual discount, VAT) and writes nothing', async () => {
    const h = harness();
    const body = dto({
      feeStructureIds: ['fs-tuition', 'fs-admission'],
      discounts: [{ feeStructureId: 'fs-admission', amount: 500, reason: 'staff child' }],
    });

    const preview = await h.service.previewInvoice(SCHOOL_ID, body, ctx);

    expect(preview.lines).toEqual([
      { feeStructureId: 'fs-tuition', kind: 'fee', name: 'Tuition', amount: 1000, discount: 100, discountSource: 'sibling_rule', taxAmount: 117, total: 1017 },
      { feeStructureId: 'fs-admission', kind: 'fee', name: 'New Admission Fee', amount: 5000, discount: 500, discountSource: 'manual', taxAmount: 0, total: 4500 },
    ]);
    expect(preview).toMatchObject({ subtotal: 6000, discountTotal: 600, taxTotal: 117, total: 5517, blockers: [] });
    expect(h.dynamoDBClient.putItem).not.toHaveBeenCalled();
    expect(h.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
    expect(h.sequenceService.nextInvoiceNumber).not.toHaveBeenCalled();
    expect(h.studentAccountsService.getOrCreate).not.toHaveBeenCalled();

    // The bill generation writes for the same body is the preview.
    await h.service.generate(SCHOOL_ID, body, ctx);
    const [entity] = h.written();
    expect(entity.grandTotal).toBe(preview.total);
    expect(entity.lineItems.map((li: any) => li.total)).toEqual(preview.lines.map(l => l.total));
  });

  it('a paid invoice for the period is a DUPLICATE_PERIOD blocker; generate refuses the same body', async () => {
    const h = harness({
      invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-paid', status: 'paid', billingPeriod: 'First Term', fees: ['fs-tuition'] })] },
    });
    const body = dto({ studentId: S2 });

    const preview = await h.service.previewInvoice(SCHOOL_ID, body, ctx);

    expect(preview.blockers).toEqual([
      expect.objectContaining({ code: 'DUPLICATE_PERIOD', invoiceId: 'inv-paid', invoiceNumber: 'INV-inv-paid', feeStructureIds: ['fs-tuition'] }),
    ]);
    expect(preview.total).toBe(1130);
    await expect(h.service.generate(SCHOOL_ID, body, ctx)).rejects.toThrow(ConflictException);
  });

  it('a trailing-space or re-cased period is still DUPLICATE_PERIOD in preview, and generate refuses it (FIN-2.5)', async () => {
    const h = harness({
      invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-paid', status: 'paid', billingPeriod: 'First Term', fees: ['fs-tuition'] })] },
    });
    for (const billingPeriod of ['First Term ', 'first term']) {
      const preview = await h.service.previewInvoice(SCHOOL_ID, dto({ studentId: S2, billingPeriod }), ctx);
      expect(preview.blockers).toEqual([expect.objectContaining({ code: 'DUPLICATE_PERIOD', invoiceId: 'inv-paid' })]);
      await expect(h.service.generate(SCHOOL_ID, dto({ studentId: S2, billingPeriod }), ctx)).rejects.toThrow(ConflictException);
    }
  });

  it('a generated invoice stores the normalised billingPeriodKey beside the label as typed', async () => {
    const h = harness();
    await h.service.generate(SCHOOL_ID, dto({ billingPeriod: '  First   Term ' }), ctx);
    const [entity] = h.written();
    expect(entity).toMatchObject({ billingPeriod: '  First   Term ', billingPeriodKey: 'first term' });
  });

  it('asking for [tuition, lab] after tuition alone was billed this period is refused, naming tuition', async () => {
    const h = harness({
      invoices: { [S1]: [invoice(S1, { invoiceId: 'inv-t', status: 'issued', billingPeriod: 'First Term', fees: ['fs-tuition'] })] },
    });
    const body = dto({ feeStructureIds: ['fs-tuition', 'fs-lab-g2'] });

    const preview = await h.service.previewInvoice(SCHOOL_ID, body, ctx);

    expect(preview.blockers).toEqual([
      expect.objectContaining({ code: 'DUPLICATE_PERIOD', invoiceId: 'inv-t', feeStructureIds: ['fs-tuition'] }),
    ]);
    const err = await h.service.generate(SCHOOL_ID, body, ctx).catch(e => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toBe(
      'An active invoice (INV-inv-t) already bills "Tuition" for billing period "First Term". ' +
        'Cancel it first, or bill a different period or fee selection.',
    );
    expect(err.getResponse()).toEqual({
      code: 'DUPLICATE_PERIOD',
      message: err.message,
      invoiceId: 'inv-t',
      invoiceNumber: 'INV-inv-t',
      feeStructureIds: ['fs-tuition'],
    });
    expect(h.written()).toHaveLength(0);
  });

  it('a one-time fee billed this year, even on a cancelled invoice, is a DUPLICATE_ONE_TIME blocker', async () => {
    const h = harness({
      invoices: { [S1]: [invoice(S1, { invoiceId: 'inv-old', status: 'cancelled', billingPeriod: 'Admission', fees: ['fs-admission'] })] },
    });
    const body = dto({ feeStructureIds: ['fs-admission'] });

    const preview = await h.service.previewInvoice(SCHOOL_ID, body, ctx);

    expect(preview.blockers).toEqual([
      expect.objectContaining({ code: 'DUPLICATE_ONE_TIME', invoiceId: 'inv-old', feeStructureIds: ['fs-admission'] }),
    ]);
    await expect(h.service.generate(SCHOOL_ID, body, ctx)).rejects.toThrow(/Duplicate one-time fee/);
  });

  it('with the student\'s grade named, a fee their enrollment type excludes is NOT_APPLICABLE — and generate refuses it', async () => {
    const h = harness();
    const body = dto({ studentId: S2, gradeLevel: '3', feeStructureIds: ['fs-tuition', 'fs-admission'] });

    const preview = await h.service.previewInvoice(SCHOOL_ID, body, ctx);

    expect(preview.blockers).toEqual([
      expect.objectContaining({ code: 'NOT_APPLICABLE', feeStructureIds: ['fs-admission'] }),
    ]);
    expect(preview.blockers[0].message).toContain('only for new_admission students; this student is returning');
    // Read for the year the restricted fee belongs to.
    expect(h.identityClient.getStudentEnrollmentType).toHaveBeenCalledWith(SCHOOL_ID, 'ay-2083', S2, ctx);
    const err = await h.service.generate(SCHOOL_ID, body, ctx).catch(e => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toContain('only for new_admission students');
  });

  it('a grade mismatch keeps generation\'s existing message', async () => {
    const h = harness();
    const preview = await h.service.previewInvoice(SCHOOL_ID, dto({ studentId: S2, gradeLevel: '3', feeStructureIds: ['fs-lab-g2'] }), ctx);

    expect(preview.blockers[0]).toMatchObject({ code: 'NOT_APPLICABLE', feeStructureIds: ['fs-lab-g2'] });
    expect(preview.blockers[0].message).toBe(
      'Fee structure "Grade 2 Lab" (fs-lab-g2) is not applicable to grade 3. Valid grades: 2',
    );
    // No enrollment-limited fee requested → no academics read.
    expect(h.identityClient.getStudentEnrollmentType).not.toHaveBeenCalled();
  });

  it('an agreement that already priced the term is an AGREEMENT_ACTIVE blocker when nothing else is left to bill', async () => {
    const h = harness({
      agreements: { [S3]: AGREEMENT },
      invoices: { [S3]: [invoice(S3, { invoiceId: 'inv-agr', billingPeriod: 'Kartik', agreementId: 'agr-1', agreementChainId: 'agr-1', fees: ['synthetic'] })] },
    });
    const body = dto({ studentId: S3 });

    const preview = await h.service.previewInvoice(SCHOOL_ID, body, ctx);

    expect(preview.blockers).toEqual([expect.objectContaining({ code: 'AGREEMENT_ACTIVE', invoiceId: 'inv-agr' })]);
    expect(preview.lines).toEqual([]);
    expect(preview.total).toBe(0);
    const err = await h.service.generate(SCHOOL_ID, body, ctx).catch(e => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'AGREEMENT_ACTIVE', existingInvoiceId: 'inv-agr' });
  });

  it('states the balance brought forward unless the invoice opts out', async () => {
    const h = harness({ balances: { [S1]: 2500.456 } });

    await expect(h.service.previewInvoice(SCHOOL_ID, dto(), ctx)).resolves.toMatchObject({ balanceBroughtForward: 2500.46 });
    const optedOut = await h.service.previewInvoice(SCHOOL_ID, dto({ includeBalanceBroughtForward: false }), ctx);
    expect(optedOut).not.toHaveProperty('balanceBroughtForward');
  });

  it('input errors still throw: an unknown fee structure, an unknown student', async () => {
    const h = harness();
    await expect(h.service.previewInvoice(SCHOOL_ID, dto({ feeStructureIds: ['fs-nope'] }), ctx)).rejects.toThrow(NotFoundException);
    await expect(h.service.previewInvoice(SCHOOL_ID, dto({ studentId: 'missing' }), ctx)).rejects.toThrow(NotFoundException);
  });
});

describe('getBillableFees — the catalog, fee by fee, for one student', () => {
  it('reports applicability, what is already billed, enrollment billing and agreement cover', async () => {
    const h = harness({
      agreements: { [S2]: AGREEMENT },
      invoices: {
        [S2]: [
          invoice(S2, { invoiceId: 'inv-paid', status: 'paid', billingPeriod: 'First Term', fees: ['fs-tuition'] }),
          invoice(S2, { invoiceId: 'inv-uniform', status: 'cancelled', billingPeriod: 'Baishakh', fees: ['fs-uniform'] }),
        ],
      },
    });

    const res = await h.service.getBillableFees(SCHOOL_ID, S2, { academicYear: '2083', billingPeriod: 'First Term' }, ctx);

    expect(res.gradeLevel).toBe('3');
    expect(res.enrollmentType).toBe('returning');
    const byId = Object.fromEntries(res.fees.map(f => [f.feeStructureId, f]));
    expect(Object.keys(byId).sort()).toEqual(['fs-admission', 'fs-free', 'fs-kit', 'fs-lab-g2', 'fs-tuition', 'fs-uniform']);
    expect(byId['fs-tuition']).toEqual({
      feeStructureId: 'fs-tuition',
      applies: true,
      billed: { invoiceId: 'inv-paid', invoiceNumber: 'INV-inv-paid', billingPeriod: 'First Term', status: 'paid' },
      autoAppliedAtEnrollment: false,
      agreementCovered: { agreementId: 'agr-1' },
    });
    expect(byId['fs-admission']).toMatchObject({ applies: false, notApplicableReason: 'enrollment_type' });
    expect(byId['fs-lab-g2']).toMatchObject({ applies: false, notApplicableReason: 'grade' });
    expect(byId['fs-uniform']).toMatchObject({ applies: true, billed: { invoiceId: 'inv-uniform', status: 'cancelled' } });
    expect(byId['fs-kit']).toMatchObject({ applies: true, autoAppliedAtEnrollment: true });
    expect(byId['fs-kit']).not.toHaveProperty('billed');
  });

  it('reads no enrollment type when no fee in the year is limited by one', async () => {
    const h = harness();

    const res = await h.service.getBillableFees(SCHOOL_ID, S2, { academicYear: '2084' }, ctx);

    expect(res).toEqual({
      gradeLevel: '3',
      enrollmentType: null,
      fees: [{ feeStructureId: 'fs-tuition-2084', applies: true, autoAppliedAtEnrollment: false }],
    });
    expect(h.identityClient.getStudentEnrollmentType).not.toHaveBeenCalled();
  });

  it('a student academics cannot find is 404', async () => {
    const h = harness();
    await expect(h.service.getBillableFees(SCHOOL_ID, 'missing', { academicYear: '2083' }, ctx)).rejects.toThrow(NotFoundException);
  });
});

describe('bulkPreview — detail=lines', () => {
  const selection = (o: Record<string, unknown> = {}) => ({
    selectionMode: 'students' as const,
    studentIds: [S1, S2, S3, S4],
    feeStructureIds: ['fs-tuition', 'fs-admission', 'fs-lab-g2'],
    billingPeriod: 'First Term',
    academicYear: '2083',
    detail: 'lines' as const,
    ...o,
  });
  const fixtures = () =>
    harness({
      agreements: { [S3]: AGREEMENT },
      invoices: {
        [S2]: [invoice(S2, { invoiceId: 'inv-paid', status: 'paid', billingPeriod: 'First Term', fees: ['fs-tuition'] })],
        [S3]: [invoice(S3, { invoiceId: 'inv-agr', billingPeriod: 'Kartik', agreementId: 'agr-1', agreementChainId: 'agr-1', fees: ['synthetic'] })],
      },
    });

  it('gives every student the status, lines and total the run would, and totals the billable ones', async () => {
    const h = fixtures();

    const res = await h.service.bulkPreview(SCHOOL_ID, selection(), ctx);
    const rows = Object.fromEntries((res.students as any[]).map(r => [r.studentId, r]));

    // New admission in grade 2 with a sibling: every fee, sibling discount on tuition.
    expect(rows[S1]).toMatchObject({ status: 'billable', gradeLevel: '2', enrollmentType: 'new_admission', total: 6317 });
    expect(rows[S1].lines.map((l: any) => [l.feeStructureId, l.total, l.discountSource])).toEqual([
      ['fs-tuition', 1017, 'sibling_rule'],
      ['fs-admission', 5000, undefined],
      ['fs-lab-g2', 300, undefined],
    ]);
    // Returning grade 3: only tuition applies, and a paid invoice already bills it.
    expect(rows[S2]).toMatchObject({
      status: 'duplicate',
      enrollmentType: 'returning',
      duplicateInvoice: { invoiceId: 'inv-paid', invoiceNumber: 'INV-inv-paid', status: 'paid' },
      lines: [],
      total: 0,
    });
    expect(res.duplicates).toEqual([{ studentId: S2, invoiceId: 'inv-paid', invoiceNumber: 'INV-inv-paid', status: 'paid' }]);
    // FIN-AG.5: the agreement already priced tuition this term, so it is
    // dropped and the uncovered lab fee still bills.
    expect(rows[S3]).toMatchObject({ status: 'billable', total: 300 });
    // Transfer in grade 5: tuition only — no admission fee, no grade-2 lab.
    expect(rows[S4]).toMatchObject({ status: 'billable', enrollmentType: 'transfer', total: 1130 });
    expect(rows[S4].lines.map((l: any) => l.feeStructureId)).toEqual(['fs-tuition']);

    expect(res.totals).toEqual({ invoices: 3, students: 4, total: 7747 });
    expect(res).toMatchObject({ duplicateCount: 1, agreementBlockedCount: 0, eligibleCount: 3, noApplicableFeesCount: 0 });
    // One enrollment read for the whole selection, for the restricted fee's year.
    expect(h.identityClient.getEnrollmentTypesForYear).toHaveBeenCalledTimes(1);
    expect(h.identityClient.getEnrollmentTypesForYear).toHaveBeenCalledWith(SCHOOL_ID, 'ay-2083', ctx);
    expect(h.dynamoDBClient.putItem).not.toHaveBeenCalled();
  });

  it('a student no requested fee applies to is no_applicable_fees', async () => {
    const h = fixtures();

    const res = await h.service.bulkPreview(
      SCHOOL_ID,
      selection({ studentIds: [S2], feeStructureIds: ['fs-admission', 'fs-lab-g2'] }),
      ctx,
    );

    expect(res.students![0]).toMatchObject({ studentId: S2, status: 'no_applicable_fees', lines: [], total: 0 });
    expect(res).toMatchObject({ noApplicableFeesCount: 1, totals: { invoices: 0, students: 1, total: 0 } });
  });

  it('skipZeroTotal on a zero batch marks every student zero_total, as the run skips them', async () => {
    const h = fixtures();

    const res = await h.service.bulkPreview(
      SCHOOL_ID,
      selection({ studentIds: [S1, S4], feeStructureIds: ['fs-free'], skipZeroTotal: true }),
      ctx,
    );

    expect((res.students as any[]).map(r => r.status)).toEqual(['zero_total', 'zero_total']);
    expect(res.totals).toEqual({ invoices: 0, students: 2, total: 0 });
  });

  it('#1512: skipZeroTotal prices a fee listed at 0 at its scheduled price for the period, so the batch is billed', async () => {
    const BUS = fee({
      feeStructureId: 'fs-bus', name: 'Bus', feeType: 'transport', amount: 0, frequency: 'monthly',
      priceSchedule: [{ feeStructureId: 'fs-bus-v2', effectiveFrom: '2026-08-01', amount: 3000, taxRate: 0, taxType: 'none' }],
    });
    const h = harness({ catalog: [BUS] });
    h.identityClient.getAcademicYears.mockResolvedValue([{ yearId: 'ay-2083', name: '2083', startDate: '2026-04-14', endDate: '2027-04-13' }]);
    const preview = (billingPeriod: string) =>
      h.service.bulkPreview(SCHOOL_ID, selection({ studentIds: [S2], feeStructureIds: ['fs-bus'], billingPeriod, skipZeroTotal: true }), ctx);

    // Bhadra 2083 begins after the change: billed at 3,000, as the run would.
    const after = await preview('2083-05');
    expect(after.students![0]).toMatchObject({ studentId: S2, total: 3000 });
    expect((after.students![0] as any).status).not.toBe('zero_total');
    expect(after.totals).toMatchObject({ invoices: 1, total: 3000 });

    // Asar 2083 is before it: the listed 0 holds and the batch is skipped.
    const before = await preview('2083-03');
    expect((before.students as any[]).map(r => r.status)).toEqual(['zero_total']);
    expect(before.totals).toMatchObject({ invoices: 0, total: 0 });
  });

  it('without detail the response keeps its old shape', async () => {
    const h = fixtures();

    const res = await h.service.bulkPreview(SCHOOL_ID, selection({ detail: undefined }), ctx);

    expect(res.totals).toBeUndefined();
    for (const row of res.students as any[]) {
      expect(row).not.toHaveProperty('status');
      expect(row).not.toHaveProperty('lines');
    }
    // The counts follow the same per-student rules.
    expect(res).toMatchObject({ duplicateCount: 1, agreementBlockedCount: 0, eligibleCount: 3 });
  });

  it('prices billable students reading their invoices once more, for the agreement-priced guard only (FIN-AG.8)', async () => {
    const invoiceScans = (h: ReturnType<typeof harness>) =>
      h.dynamoDBClient.queryGSI.mock.calls.filter((c: any[]) => c[1] === 'GSI2' && c[3] === 'INVOICE').length;
    // Tuition (period), admission (one-time) and the kit (annual): every guard has fees to check.
    const fees = { studentIds: [S1, S4], feeStructureIds: ['fs-tuition', 'fs-admission', 'fs-kit'] };

    const plain = fixtures();
    await plain.service.bulkPreview(SCHOOL_ID, selection({ ...fees, detail: undefined }), ctx);
    const detailed = fixtures();
    const res = await detailed.service.bulkPreview(SCHOOL_ID, selection(fees), ctx);

    expect((res.students as any[]).map(r => r.status)).toEqual(['billable', 'billable']);
    // The bulk duplicate check covers the period and annual guards; the run
    // also refuses a fee an agreement already priced, so the preview reads
    // each student's invoices once for that.
    expect(invoiceScans(detailed)).toBe(invoiceScans(plain) + fees.studentIds.length);
    // One call each: the preview's segment counters, never the planner's one-time guard.
    expect(jest.mocked(detailed.service.listForStudents).mock.calls).toHaveLength(
      jest.mocked(plain.service.listForStudents).mock.calls.length,
    );
  });

  it('needs academicYear and fees, and prices at most 500 students per request', async () => {
    const h = fixtures();
    await expect(h.service.bulkPreview(SCHOOL_ID, selection({ academicYear: undefined }), ctx)).rejects.toThrow(BadRequestException);
    await expect(h.service.bulkPreview(SCHOOL_ID, selection({ feeStructureIds: [] }), ctx)).rejects.toThrow(BadRequestException);

    const many = Array.from({ length: 501 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const err = await h.service.bulkPreview(SCHOOL_ID, selection({ studentIds: many }), ctx).catch(e => e);
    expect(err).toBeInstanceOf(PayloadTooLargeException);
    expect(err.getResponse()).toMatchObject({ code: 'BULK_PREVIEW_DETAIL_LIMIT_EXCEEDED', resolvedStudentCount: 501, limit: 500 });
  });
});

describe("bulkPreview detail=lines — another school's student (review A8)", () => {
  const selection = {
    selectionMode: 'students' as const,
    studentIds: [S1, S4],
    feeStructureIds: ['fs-tuition'],
    billingPeriod: 'First Term',
    academicYear: '2083',
    detail: 'lines' as const,
  };

  it('is left out of the totals, as the run skips them', async () => {
    const h = harness();
    // S4 is not on this school's roster, and academics places them elsewhere.
    h.identityClient.getStudentInfo.mockImplementation(async (id: string) =>
      id === S4 ? { studentId: id, schoolId: 'other-school', firstName: 'S', lastName: '4', gradeLevel: '5' } : null,
    );

    const res = await h.service.bulkPreview(SCHOOL_ID, selection, ctx);
    const rows = Object.fromEntries((res.students as any[]).map(r => [r.studentId, r]));

    expect(rows[S4]).toMatchObject({ status: 'unavailable', lines: [], total: 0 });
    expect(rows[S4].error).toContain('not a student of this school');
    expect(rows[S1]).toMatchObject({ status: 'billable' });
    expect(res.totals).toMatchObject({ invoices: 1, students: 2, total: rows[S1].total });
    // S1 is on the roster, so it costs no lookup.
    expect(h.identityClient.getStudentInfo).not.toHaveBeenCalledWith(S1, expect.anything());
  });

  it('a student academics cannot find is not counted either', async () => {
    const h = harness();
    h.identityClient.getStudentInfo.mockResolvedValue(null);

    const res = await h.service.bulkPreview(SCHOOL_ID, selection, ctx);
    const row = (res.students as any[]).find(r => r.studentId === S4);

    expect(row).toMatchObject({ status: 'unavailable', total: 0 });
    expect(res.totals).toMatchObject({ invoices: 1 });
  });

  it('an academics outage marks the student try-again, asks for the strict lookup, and still previews the rest (review N2)', async () => {
    const h = harness();
    h.identityClient.getStudentInfo.mockRejectedValue(new Error('IDENTITY_UNAVAILABLE'));

    const res = await h.service.bulkPreview(SCHOOL_ID, selection, ctx);
    const row = (res.students as any[]).find(r => r.studentId === S4);

    expect(row).toMatchObject({ status: 'unavailable', total: 0 });
    expect(row.error).toContain('try again');
    expect(res.totals).toMatchObject({ invoices: 1 });
    expect(h.identityClient.getStudentInfo).toHaveBeenCalledWith(S4, expect.anything(), { strict: true });
  });
});

describe('a manual discount cannot exceed its fee line (FIN-2.1, F-08)', () => {
  // fs-admission is 5,000 with no tax (ALL_FEES).
  it('a discount larger than the fee is refused: 400 DISCOUNT_EXCEEDS_LINE on generate, a blocker in preview, nothing written', async () => {
    const h = harness();
    const body = dto({ studentId: S2, feeStructureIds: ['fs-admission'], discounts: [{ feeStructureId: 'fs-admission', amount: 5000.01 }] });
    await expect(h.service.generate(SCHOOL_ID, body, ctx)).rejects.toMatchObject({
      status: 400,
      response: expect.objectContaining({ code: 'DISCOUNT_EXCEEDS_LINE', params: { feeStructureIds: ['fs-admission'] } }),
    });
    const preview = await h.service.previewInvoice(SCHOOL_ID, body, ctx);
    expect(preview.blockers).toEqual([expect.objectContaining({ code: 'DISCOUNT_EXCEEDS_LINE', feeStructureIds: ['fs-admission'] })]);
    expect(h.written()).toHaveLength(0);
  });

  it('a discount equal to the fee is allowed: the line totals 0', async () => {
    const h = harness();
    await h.service.generate(SCHOOL_ID, dto({ studentId: S2, feeStructureIds: ['fs-admission'], discounts: [{ feeStructureId: 'fs-admission', amount: 5000 }] }), ctx);
    const [e] = h.written();
    expect(e.lineItems[0]).toMatchObject({ discount: 5000, total: 0 });
    expect(e.grandTotal).toBe(0);
  });

  it('the bulk worker refuses an oversized discount too', async () => {
    const h = harness();
    await expect(
      h.service.generateForBulkWorker(
        SCHOOL_ID,
        { ...dto({ studentId: S2, feeStructureIds: ['fs-admission'], discounts: [{ feeStructureId: 'fs-admission', amount: 9000 }] }), preAllocatedInvoiceNumber: 'INV-1', cachedSchoolName: 'S', cachedCurrency: 'NPR' },
        ctx,
      ),
    ).rejects.toMatchObject({ response: expect.objectContaining({ code: 'DISCOUNT_EXCEEDS_LINE' }) });
  });
});

describe('no negative line or total is saved or issued (FIN-2.2, F-08)', () => {
  it('assertNoNegativeAmounts refuses a negative line or total with 400 INVOICE_TOTAL_NEGATIVE, and passes zero', () => {
    expect(() => assertNoNegativeAmounts({ invoiceNumber: 'INV-1', grandTotal: 0, lineItems: [{ total: 0 }] })).not.toThrow();
    for (const inv of [
      { invoiceNumber: 'INV-1', grandTotal: -1, lineItems: [{ id: 'a', total: -1 }] },
      { invoiceNumber: 'INV-2', grandTotal: 100, lineItems: [{ id: 'a', description: 'Refund line', total: -50 }, { id: 'b', total: 150 }] },
      { invoiceNumber: 'INV-3', grandTotal: -0.01, lineItems: [] },
    ]) {
      expect(() => assertNoNegativeAmounts(inv)).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'INVOICE_TOTAL_NEGATIVE' }) }));
    }
  });

  it('generate refuses an invoice with a negative custom line, writing nothing', async () => {
    const h = harness();
    await expect(
      h.service.generate(SCHOOL_ID, dto({ studentId: S2, feeStructureIds: ['fs-admission'], customLineItems: [{ name: 'Credit', feeType: 'other', amount: -6000 }] }), ctx),
    ).rejects.toMatchObject({ response: expect.objectContaining({ code: 'INVOICE_TOTAL_NEGATIVE' }) });
    expect(h.written()).toHaveLength(0);
    expect(h.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
    // Refused right after planning, before the account or a number is touched (review #8).
    expect(h.studentAccountsService.getOrCreate).not.toHaveBeenCalled();
    expect(h.sequenceService.nextInvoiceNumber).not.toHaveBeenCalled();
  });

  it('the bulk worker path refuses a negative invoice too, writing nothing', async () => {
    const h = harness();
    await expect(
      h.service.generateForBulkWorker(
        SCHOOL_ID,
        dto({ studentId: S2, feeStructureIds: ['fs-admission'], customLineItems: [{ name: 'Credit', feeType: 'other', amount: -6000 }], preAllocatedInvoiceNumber: 'INV-N-1', cachedSchoolName: 'S', cachedCurrency: 'NPR' }),
        ctx,
      ),
    ).rejects.toMatchObject({ response: expect.objectContaining({ code: 'INVOICE_TOTAL_NEGATIVE' }) });
    expect(h.dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });
});

describe('a monthly or quarterly fee is refused without a billing period on every path (FIN-2.8)', () => {
  const MONTHLY = { ...TUITION, feeStructureId: 'fs-monthly', name: 'Monthly Tuition', frequency: 'monthly' };
  const refused = { response: expect.objectContaining({ code: 'BILLING_PERIOD_REQUIRED' }) };

  it('the async bulk path checks before queueing a job (review #7)', async () => {
    const h = harness({ catalog: [MONTHLY] });
    await expect(h.service.assertBulkRequestBillable(SCHOOL_ID, { feeStructureIds: ['fs-monthly'], academicYear: '2083' }, ctx)).rejects.toMatchObject(refused);
    await expect(
      h.service.assertBulkRequestBillable(SCHOOL_ID, { feeStructureIds: ['fs-monthly'], academicYear: '2083', billingPeriod: 'Shrawan 2083' }, ctx),
    ).resolves.toBeUndefined();
  });

  it('generate, preview, bulk preview, bulk generate and the bulk worker', async () => {
    const h = harness({ catalog: [MONTHLY] });
    const body = dto({ studentId: S2, feeStructureIds: ['fs-monthly'], billingPeriod: undefined });
    await expect(h.service.generate(SCHOOL_ID, body, ctx)).rejects.toMatchObject(refused);
    await expect(h.service.previewInvoice(SCHOOL_ID, body, ctx)).rejects.toMatchObject(refused);
    await expect(
      h.service.bulkPreview(SCHOOL_ID, { selectionMode: 'students', studentIds: [S2], feeStructureIds: ['fs-monthly'], academicYear: '2083' } as any, ctx),
    ).rejects.toMatchObject(refused);
    await expect(
      h.service.generateBulk(SCHOOL_ID, { selectionMode: 'students', studentIds: [S2], feeStructureIds: ['fs-monthly'], academicYear: '2083', dueDate: '2026-12-01' } as any, ctx),
    ).rejects.toMatchObject(refused);
    await expect(
      h.service.generateForBulkWorker(SCHOOL_ID, { ...body, preAllocatedInvoiceNumber: 'INV-1', cachedSchoolName: 'S', cachedCurrency: 'NPR' }, ctx),
    ).rejects.toMatchObject(refused);
    expect(h.written()).toHaveLength(0);
  });

  it('the same fee with a period is billed', async () => {
    const h = harness({ catalog: [MONTHLY] });
    await h.service.generate(SCHOOL_ID, dto({ studentId: S2, feeStructureIds: ['fs-monthly'], billingPeriod: 'Shrawan 2083' }), ctx);
    expect(h.written()).toHaveLength(1);
  });
});

describe('invoice-number uniqueness (FIN-2.18, F-10.5)', () => {
  /** The table's conditional puts, in memory: a claimed number cancels the whole transaction. */
  const claimsInMemory = (h: ReturnType<typeof harness>) => {
    const claimed = new Set<string>();
    h.dynamoDBClient.transactWrite = jest.fn(async (_c: unknown, items: any[]) => {
      const reasons = items.map((it) =>
        it.Put?.ConditionExpression && claimed.has(it.Put.Item.entityKey) ? { Code: 'ConditionalCheckFailed' } : { Code: 'None' },
      );
      if (reasons.some((r) => r.Code !== 'None')) {
        throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: reasons });
      }
      for (const it of items) if (it.Put?.Item?.entityType === 'INVOICE_NUMBER') claimed.add(it.Put.Item.entityKey);
    });
    return claimed;
  };

  it('claims INVOICE_NUMBER#{school}#{number} before the invoice is written', async () => {
    const h = harness();
    const claimed = claimsInMemory(h);
    await h.service.generate(SCHOOL_ID, dto({ studentId: S2 }), ctx);
    const [e] = h.written();
    expect([...claimed]).toEqual([`INVOICE_NUMBER#${SCHOOL_ID}#${e.invoiceNumber}`]);
    // The claim and the invoice commit in one transaction (review #1 on #751).
    const items = h.dynamoDBClient.transactWrite.mock.calls[0][1];
    expect(items.map((it: any) => it.Put.Item.entityType)).toEqual(['INVOICE_NUMBER', 'INVOICE_PERIOD', 'INVOICE']);
    expect(items[0].Put.Item).toMatchObject({ invoiceId: e.invoiceId });
  });

  it('a number already in use is refused with 409 DUPLICATE_INVOICE_NUMBER and no second invoice is written', async () => {
    const h = harness();
    const claimed = claimsInMemory(h);
    h.sequenceService.nextInvoiceNumber.mockResolvedValue('INV-SAME-2611-0001');
    await h.service.generate(SCHOOL_ID, dto({ studentId: S2 }), ctx);
    await expect(h.service.generate(SCHOOL_ID, dto({ studentId: S2, billingPeriod: 'Second Term' }), ctx)).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: 'DUPLICATE_INVOICE_NUMBER', params: { invoiceNumber: 'INV-SAME-2611-0001' } }),
    });
    // The second invoice was in the cancelled transaction, so it was never written.
    expect(h.dynamoDBClient.transactWrite).toHaveBeenCalledTimes(2);
    expect([...claimed]).toEqual([`INVOICE_NUMBER#${SCHOOL_ID}#INV-SAME-2611-0001`]);
  });

  it('a throttled write retried by the bulk worker leaves no orphan claim (probe P6)', async () => {
    const h = harness();
    const claimed = claimsInMemory(h);
    const commit = h.dynamoDBClient.transactWrite;
    h.dynamoDBClient.transactWrite = jest
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('throttled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ThrottlingError' }, { Code: 'ThrottlingError' }] }))
      .mockImplementation(commit);
    const bulk = (n: string) =>
      h.service.generateForBulkWorker(
        SCHOOL_ID,
        dto({ studentId: S2, preAllocatedInvoiceNumber: n, cachedSchoolName: 'S', cachedCurrency: 'NPR' }),
        ctx,
      );
    await expect(bulk('INV-B-0001')).rejects.toMatchObject({ name: 'TransactionCanceledException' });
    await bulk('INV-B-0001');
    expect([...claimed]).toEqual([`INVOICE_NUMBER#${SCHOOL_ID}#INV-B-0001`]);
    expect(h.dynamoDBClient.transactWrite.mock.calls[1][1].map((it: any) => it.Put.Item.entityType)).toEqual(['INVOICE_NUMBER', 'INVOICE_PERIOD', 'INVOICE']);
  });
});

describe('invoice header totals tie out to the paisa (FIN-2.14, F-05)', () => {
  const paisa = (n: number) => Math.round(Number((n * 100).toPrecision(12)));

  it.each([
    ['0.005 discounts on a 13% VAT line and a tax-free line', [
      { feeStructureId: 'fs-tuition', amount: 0.005, reason: 'rounding probe' },
      { feeStructureId: 'fs-admission', amount: 0.005, reason: 'rounding probe' },
    ]],
    ['a 333.335 discount on the VAT line', [{ feeStructureId: 'fs-tuition', amount: 333.335, reason: 'probe' }]],
  ])('%s: subtotal − discountTotal + taxTotal = grandTotal exactly', async (_label, discounts) => {
    const h = harness();
    await h.service.generate(SCHOOL_ID, dto({ studentId: S2, feeStructureIds: ['fs-tuition', 'fs-admission'], discounts }), ctx);
    const [e] = h.written();
    expect(paisa(e.subtotal) - paisa(e.discountTotal) + paisa(e.taxTotal)).toBe(paisa(e.grandTotal));
    for (const li of e.lineItems) {
      for (const v of [li.discount, li.taxAmount, li.total]) expect(Number.isInteger(Number((v * 100).toPrecision(12)))).toBe(true);
      expect(paisa(li.amount * li.quantity) - paisa(li.discount) + paisa(li.taxAmount)).toBe(paisa(li.total));
    }
    expect(paisa(e.discountTotal)).toBe(e.lineItems.reduce((t: number, li: any) => t + paisa(li.discount), 0));
  });

  it('a 0.005 line discount is one paisa on the line and in the header, not 0.005 in one and 0.01 in the other', async () => {
    const h = harness();
    await h.service.generate(SCHOOL_ID, dto({ studentId: S2, feeStructureIds: ['fs-admission'], discounts: [{ feeStructureId: 'fs-admission', amount: 0.005 }] }), ctx);
    const [e] = h.written();
    expect(e.lineItems[0].discount).toBe(0.01);
    expect(e.discountTotal).toBe(0.01);
    expect(e.grandTotal).toBe(4999.99);
  });
});

describe('fee structures that cannot be billed are refused on every generation path (FIN-2.10)', () => {
  const RETIRED = { ...TUITION, feeStructureId: 'fs-old', name: 'Old Tuition', isActive: false };
  const DELETED = { ...TUITION, feeStructureId: 'fs-gone', name: 'Gone Fee', isActive: false, deletedAt: '2026-11-01T00:00:00.000Z' };
  const notBillable = { response: expect.objectContaining({ code: 'FEE_STRUCTURE_NOT_BILLABLE' }) };

  it.each([
    ['an inactive or superseded version', ['fs-old'], 'inactive'],
    ['a deleted fee', ['fs-gone'], 'deleted'],
    ["another year's fee", ['fs-tuition-2084'], 'other_year'],
  ])('generate and preview refuse %s with 400, writing nothing', async (_label, feeStructureIds, reason) => {
    const h = harness({ catalog: [RETIRED, DELETED, TUITION_2084] });
    await expect(h.service.generate(SCHOOL_ID, dto({ feeStructureIds }), ctx)).rejects.toMatchObject({
      status: 400,
      response: expect.objectContaining({
        code: 'FEE_STRUCTURE_NOT_BILLABLE',
        params: { fees: [expect.objectContaining({ reason })] },
      }),
    });
    await expect(h.service.previewInvoice(SCHOOL_ID, dto({ feeStructureIds }), ctx)).rejects.toMatchObject(notBillable);
    expect(h.written()).toHaveLength(0);
  });

  it('bulk preview and bulk generate refuse before touching any student', async () => {
    const h = harness({ catalog: [RETIRED] });
    await expect(
      h.service.bulkPreview(SCHOOL_ID, { selectionMode: 'students', studentIds: [S1], feeStructureIds: ['fs-old'], billingPeriod: 'First Term', academicYear: '2083' } as any, ctx),
    ).rejects.toMatchObject(notBillable);
    await expect(
      h.service.generateBulk(
        SCHOOL_ID,
        { selectionMode: 'students', studentIds: [S1, S2], feeStructureIds: ['fs-tuition', 'fs-old'], academicYear: '2083', billingPeriod: 'Second Term', dueDate: '2026-12-01' } as any,
        ctx,
      ),
    ).rejects.toMatchObject(notBillable);
    expect(h.written()).toHaveLength(0);
  });

  it("the bulk worker's generate refuses too", async () => {
    const h = harness({ catalog: [RETIRED] });
    await expect(
      h.service.generateForBulkWorker(
        SCHOOL_ID,
        { ...dto({ feeStructureIds: ['fs-old'] }), preAllocatedInvoiceNumber: 'INV-1', cachedSchoolName: 'S', cachedCurrency: 'NPR' },
        ctx,
      ),
    ).rejects.toMatchObject(notBillable);
  });
});

describe('generateBulk — generation follows the same rules', () => {
  const bulk = (o: Record<string, unknown>) =>
    ({
      selectionMode: 'students',
      academicYear: '2083',
      billingPeriod: 'Second Term',
      dueDate: '2026-12-01',
      ...o,
    }) as any;

  it('bills a new admission fee to new admissions only', async () => {
    const h = harness();

    const res = await h.service.generateBulk(
      SCHOOL_ID,
      bulk({ studentIds: [S1, S2], feeStructureIds: ['fs-tuition', 'fs-admission'] }),
      ctx,
    );

    expect(res).toMatchObject({ generated: 2, skipped: 0, errors: [] });
    const billed = Object.fromEntries(h.written().map((e: any) => [e.studentId, e.lineItems.map((li: any) => li.feeStructureId)]));
    expect(billed).toEqual({ [S1]: ['fs-tuition', 'fs-admission'], [S2]: ['fs-tuition'] });
  });

  it('checks duplicates against each student\'s own fees, so a grade-3 student already billed tuition is skipped', async () => {
    const h = harness({
      invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-paid', status: 'paid', billingPeriod: 'First Term', fees: ['fs-tuition'] })] },
    });

    const res = await h.service.generateBulk(
      SCHOOL_ID,
      bulk({ studentIds: [S2], feeStructureIds: ['fs-tuition', 'fs-lab-g2'], billingPeriod: 'First Term' }),
      ctx,
    );

    // The batch's fee set (tuition + grade-2 lab) is on no invoice; the
    // student's own (tuition) is — on a paid one.
    expect(res.skippedStudents).toEqual([{ studentId: S2, reason: 'duplicate', invoiceId: 'inv-paid' }]);
    expect(h.written()).toHaveLength(0);
  });

  it('a one-time fee already billed this year is a duplicate skip, not an error', async () => {
    const h = harness({
      invoices: { [S1]: [invoice(S1, { invoiceId: 'inv-old', status: 'cancelled', billingPeriod: 'Admission', fees: ['fs-admission'] })] },
    });

    const res = await h.service.generateBulk(SCHOOL_ID, bulk({ studentIds: [S1], feeStructureIds: ['fs-admission'] }), ctx);

    expect(res).toMatchObject({ generated: 0, errors: [], skippedStudents: [{ studentId: S1, reason: 'duplicate', invoiceId: 'inv-old' }] });
  });

  it('refuses the run with 503 when enrollment types cannot be read for a restricted fee, and never reads them otherwise', async () => {
    const h = harness();
    h.identityClient.getEnrollmentTypesForYear.mockRejectedValue(
      new ServiceUnavailableException({ code: 'ENROLLMENT_TYPES_UNAVAILABLE' }),
    );

    await expect(
      h.service.generateBulk(SCHOOL_ID, bulk({ studentIds: [S1, S2], feeStructureIds: ['fs-tuition', 'fs-admission'] }), ctx),
    ).rejects.toThrow(ServiceUnavailableException);
    expect(h.written()).toHaveLength(0);

    await h.service.generateBulk(SCHOOL_ID, bulk({ studentIds: [S1], feeStructureIds: ['fs-tuition'] }), ctx);
    expect(h.identityClient.getEnrollmentTypesForYear).toHaveBeenCalledTimes(1);
    expect(h.written()).toHaveLength(1);
  });
});

describe('fee families — a fee is already billed under any of its ids', () => {
  const RETIRED_TUITION = { ...TUITION, feeStructureId: 'fs-tuition-retired', isActive: false, duplicateOfFeeStructureId: 'fs-tuition' };
  const TUITION_COPY = { ...TUITION, feeStructureId: 'fs-tuition-copy', name: '  tuition ' };
  const TUITION_V1 = { ...TUITION, feeStructureId: 'fs-tuition-v1', amount: 900, isActive: false };
  const TUITION_V2 = { ...TUITION, versionParentId: 'fs-tuition-v1', version: 2 };
  const RETIRED_ADMISSION = { ...ADMISSION, feeStructureId: 'fs-admission-retired', isActive: false, duplicateOfFeeStructureId: 'fs-admission' };

  it('the pure guards match through the family map and name the requested id', () => {
    const families = new Map([['fs-tuition', new Set(['fs-tuition', 'fs-tuition-retired'])]]);
    const invs = [{ invoiceId: 'old', invoiceNumber: 'O', status: 'issued', billingPeriod: 'First Term', lineItems: [{ feeStructureId: 'fs-tuition-retired' }] }];

    expect(findPeriodDuplicate(invs, ['fs-tuition'], 'First Term')).toBeUndefined();
    const dup = findPeriodDuplicate(invs, ['fs-tuition', 'fs-lab-g2'], 'First Term', undefined, families);
    expect(dup?.invoiceId).toBe('old');
    expect(billedFeeIds(dup!, ['fs-tuition', 'fs-lab-g2'], families)).toEqual(['fs-tuition']);
  });

  it('a term billed under a copy the dedupe script retired blocks the kept fee, and the blocker names the kept fee', async () => {
    const h = harness({
      catalog: [RETIRED_TUITION],
      invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-copy', billingPeriod: 'First Term', fees: ['fs-tuition-retired'] })] },
    });
    const body = dto({ studentId: S2 });

    const preview = await h.service.previewInvoice(SCHOOL_ID, body, ctx);

    expect(preview.blockers).toEqual([
      expect.objectContaining({ code: 'DUPLICATE_PERIOD', invoiceId: 'inv-copy', feeStructureIds: ['fs-tuition'] }),
    ]);
    await expect(h.service.generate(SCHOOL_ID, body, ctx)).rejects.toThrow(ConflictException);
    expect(h.written()).toHaveLength(0);
  });

  it('a term billed under an earlier version blocks the current version', async () => {
    const h = harness({
      catalog: [TUITION_V1, TUITION_V2],
      invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-v1', billingPeriod: 'First Term', fees: ['fs-tuition-v1'] })] },
    });

    const preview = await h.service.previewInvoice(SCHOOL_ID, dto({ studentId: S2 }), ctx);

    expect(preview.blockers).toEqual([
      expect.objectContaining({ code: 'DUPLICATE_PERIOD', invoiceId: 'inv-v1', feeStructureIds: ['fs-tuition'] }),
    ]);
  });

  it('a term billed under one active copy blocks the other copy', async () => {
    const h = harness({
      catalog: [TUITION_COPY],
      invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-t', billingPeriod: 'First Term', fees: ['fs-tuition'] })] },
    });

    const preview = await h.service.previewInvoice(SCHOOL_ID, dto({ studentId: S2, feeStructureIds: ['fs-tuition-copy'] }), ctx);

    expect(preview.blockers).toEqual([
      expect.objectContaining({ code: 'DUPLICATE_PERIOD', invoiceId: 'inv-t', feeStructureIds: ['fs-tuition-copy'] }),
    ]);
  });

  it('a one-time fee billed under a retired copy is a DUPLICATE_ONE_TIME blocker on the kept fee', async () => {
    const h = harness({
      catalog: [RETIRED_ADMISSION],
      invoices: { [S1]: [invoice(S1, { invoiceId: 'inv-adm', billingPeriod: 'Admission', fees: ['fs-admission-retired'] })] },
    });

    const preview = await h.service.previewInvoice(SCHOOL_ID, dto({ feeStructureIds: ['fs-admission'] }), ctx);

    expect(preview.blockers).toEqual([
      expect.objectContaining({ code: 'DUPLICATE_ONE_TIME', invoiceId: 'inv-adm', feeStructureIds: ['fs-admission'] }),
    ]);
  });

  it('billable-fees reports a fee billed under an earlier version as billed', async () => {
    const h = harness({
      catalog: [TUITION_V1, TUITION_V2],
      invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-v1', billingPeriod: 'First Term', fees: ['fs-tuition-v1'] })] },
    });

    const res = await h.service.getBillableFees(SCHOOL_ID, S2, { academicYear: '2083', billingPeriod: 'First Term' }, ctx);

    expect(res.fees.find(f => f.feeStructureId === 'fs-tuition')).toMatchObject({
      billed: { invoiceId: 'inv-v1', billingPeriod: 'First Term', status: 'issued' },
    });
    expect(res.fees.map(f => f.feeStructureId)).not.toContain('fs-tuition-v1');
  });

  it('bulk preview and the run skip a student billed under a copy, reading the families once per request', async () => {
    const h = harness({
      catalog: [RETIRED_TUITION],
      invoices: { [S4]: [invoice(S4, { invoiceId: 'inv-copy', billingPeriod: 'First Term', fees: ['fs-tuition-retired'] })] },
    });
    const selection = {
      selectionMode: 'students' as const,
      studentIds: [S2, S4],
      feeStructureIds: ['fs-tuition'],
      billingPeriod: 'First Term',
      academicYear: '2083',
    };

    const preview = await h.service.bulkPreview(SCHOOL_ID, { ...selection, detail: 'lines' }, ctx);
    const rows = Object.fromEntries((preview.students as any[]).map(r => [r.studentId, r]));
    expect(rows[S4]).toMatchObject({ status: 'duplicate', duplicateInvoice: { invoiceId: 'inv-copy' } });
    expect(rows[S2]).toMatchObject({ status: 'billable' });
    expect(h.feeStructuresService.getFeeFamilies).toHaveBeenCalledTimes(1);

    h.feeStructuresService.getFeeFamilies.mockClear();
    const run = await h.service.generateBulk(SCHOOL_ID, { ...selection, dueDate: '2026-12-01' }, ctx);
    expect(run.skippedStudents).toEqual([{ studentId: S4, reason: 'duplicate', invoiceId: 'inv-copy' }]);
    expect(run.generated).toBe(1);
    expect(h.feeStructuresService.getFeeFamilies).toHaveBeenCalledTimes(1);
  });
});

describe('annual fees bill once per academic year', () => {
  it('findBilledAnnualFees counts the statuses the period guard counts, in the year only', () => {
    const rows = [
      { invoiceId: 'gone', academicYear: '2083', status: 'cancelled', lineItems: [{ feeStructureId: 'a' }] },
      { invoiceId: 'off', academicYear: '2083', status: 'written_off', lineItems: [{ feeStructureId: 'a' }] },
      { invoiceId: 'last-year', academicYear: '2082', status: 'paid', lineItems: [{ feeStructureId: 'b' }] },
      { invoiceId: 'draft', academicYear: '2083', status: 'draft', lineItems: [{ feeStructureId: 'b' }] },
    ];

    const billed = findBilledAnnualFees(rows, ['a', 'b'], '2083');

    expect([...billed.entries()].map(([id, inv]) => [id, inv.invoiceId])).toEqual([['b', 'draft']]);
    expect(findBilledAnnualFees(rows, ['b'], undefined).size).toBe(0);
  });

  it('an annual fee billed in another period is a DUPLICATE_PERIOD blocker naming only that fee; generate refuses it', async () => {
    const h = harness({
      invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-kit', billingPeriod: 'First Term', fees: ['fs-kit'] })] },
    });
    const body = dto({ studentId: S2, billingPeriod: 'Second Term', feeStructureIds: ['fs-tuition', 'fs-kit'] });

    const preview = await h.service.previewInvoice(SCHOOL_ID, body, ctx);

    expect(preview.blockers).toEqual([
      expect.objectContaining({ code: 'DUPLICATE_PERIOD', invoiceId: 'inv-kit', invoiceNumber: 'INV-inv-kit', feeStructureIds: ['fs-kit'] }),
    ]);
    const err = await h.service.generate(SCHOOL_ID, body, ctx).catch(e => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toBe(
      'An active invoice (INV-inv-kit) already bills annual fee(s) "Enrollment Kit" for academic year 2083. ' +
        'An annual fee is billed once a year: cancel that invoice first, or leave the fee out.',
    );
    // The 409 body is the preview's blocker: code and payload included.
    expect(err.getResponse()).toEqual(preview.blockers[0]);
    expect(h.written()).toHaveLength(0);
  });

  it('billed in the same period, the preview reports the invoice once', async () => {
    const h = harness({
      invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-kit', billingPeriod: 'First Term', fees: ['fs-kit'] })] },
    });

    const preview = await h.service.previewInvoice(SCHOOL_ID, dto({ studentId: S2, feeStructureIds: ['fs-kit'] }), ctx);

    expect(preview.blockers).toHaveLength(1);
    expect(preview.blockers[0]).toMatchObject({ code: 'DUPLICATE_PERIOD', feeStructureIds: ['fs-kit'] });
  });

  it('applies with no billing period on the request', async () => {
    const h = harness({
      invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-kit', billingPeriod: 'First Term', fees: ['fs-kit'] })] },
    });

    const preview = await h.service.previewInvoice(SCHOOL_ID, dto({ studentId: S2, billingPeriod: undefined, feeStructureIds: ['fs-kit'] }), ctx);

    expect(preview.blockers).toEqual([expect.objectContaining({ code: 'DUPLICATE_PERIOD', feeStructureIds: ['fs-kit'] })]);
  });

  it('a cancelled invoice frees the annual fee', async () => {
    const h = harness({
      invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-kit', status: 'cancelled', billingPeriod: 'First Term', fees: ['fs-kit'] })] },
    });
    const body = dto({ studentId: S2, billingPeriod: 'Second Term', feeStructureIds: ['fs-kit'] });

    await expect(h.service.previewInvoice(SCHOOL_ID, body, ctx)).resolves.toMatchObject({ blockers: [] });
    await h.service.generate(SCHOOL_ID, body, ctx);
    expect(h.written()).toHaveLength(1);
  });

  it('billable-fees reports an annual fee as billed without a billing period', async () => {
    const h = harness({
      invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-kit', status: 'paid', billingPeriod: 'First Term', fees: ['fs-kit'] })] },
    });

    const res = await h.service.getBillableFees(SCHOOL_ID, S2, { academicYear: '2083' }, ctx);

    expect(res.fees.find(f => f.feeStructureId === 'fs-kit')).toMatchObject({
      billed: { invoiceId: 'inv-kit', billingPeriod: 'First Term', status: 'paid' },
    });
    expect(res.fees.find(f => f.feeStructureId === 'fs-tuition')).not.toHaveProperty('billed');
  });

  it('bulk preview and the run treat a student already billed the annual fee this year as a duplicate', async () => {
    const h = harness({
      invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-kit', billingPeriod: 'First Term', fees: ['fs-kit'] })] },
    });
    const selection = {
      selectionMode: 'students' as const,
      studentIds: [S2, S4],
      feeStructureIds: ['fs-kit'],
      billingPeriod: 'Second Term',
      academicYear: '2083',
    };

    const preview = await h.service.bulkPreview(SCHOOL_ID, { ...selection, detail: 'lines' }, ctx);
    expect((preview.students as any[]).map(r => [r.studentId, r.status])).toEqual([[S2, 'duplicate'], [S4, 'billable']]);

    const run = await h.service.generateBulk(SCHOOL_ID, { ...selection, dueDate: '2026-12-01' }, ctx);
    expect(run.skippedStudents).toEqual([{ studentId: S2, reason: 'duplicate', invoiceId: 'inv-kit' }]);
    expect(run.generated).toBe(1);
  });
});

describe('renaming the academic year never lets a yearly fee be billed twice', () => {
  const RENAMED = '2083-academic-year';
  // Billed while the year was still called "2083"; the fees keep that label.
  const billedBeforeRename = () =>
    harness({
      invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-old', status: 'paid', billingPeriod: 'First Term', fees: ['fs-kit', 'fs-uniform'] })] },
    });
  const renamed = (h: ReturnType<typeof harness>) => {
    h.identityClient.getAcademicYears.mockResolvedValue([{ yearId: 'ay-2083', name: RENAMED }]);
    return h;
  };

  it.each([
    ['annual', 'fs-kit', 'DUPLICATE_PERIOD'],
    ['one-time', 'fs-uniform', 'DUPLICATE_ONE_TIME'],
  ])('%s fee: preview blocks it and generate writes nothing', async (_kind, feeId, code) => {
    const h = renamed(billedBeforeRename());
    const body = dto({ studentId: S2, academicYear: RENAMED, billingPeriod: 'Second Term', feeStructureIds: [feeId] });

    const preview = await h.service.previewInvoice(SCHOOL_ID, body, ctx);

    expect(preview.blockers).toEqual([expect.objectContaining({ code, invoiceId: 'inv-old' })]);
    await expect(h.service.generate(SCHOOL_ID, body, ctx)).rejects.toBeDefined();
    expect(h.written()).toHaveLength(0);
  });

  it('billable-fees shows both as billed', async () => {
    const h = renamed(billedBeforeRename());
    // The catalog lists the year's fees under the label they carry.
    h.feeStructuresService.listActiveForYear.mockImplementation(async () => [ENROL_KIT, UNIFORM]);

    const res = await h.service.getBillableFees(SCHOOL_ID, S2, { academicYear: RENAMED }, ctx);

    expect(res.fees.map(f => f.billed?.invoiceId)).toEqual(['inv-old', 'inv-old']);
  });

  it('a bill stamped with a name the year had between two renames still counts', async () => {
    const h = renamed(harness({ invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-mid', academicYear: '2083-84', fees: ['fs-kit'] })] } }));

    const preview = await h.service.previewInvoice(SCHOOL_ID, dto({ studentId: S2, academicYear: RENAMED, feeStructureIds: ['fs-kit'] }), ctx);

    expect(preview.blockers).toEqual([expect.objectContaining({ invoiceId: 'inv-mid' })]);
  });

  it("an invoice carrying another year's name does not count", async () => {
    const h = harness({ invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-prev', academicYear: '2082', fees: ['fs-kit'] })] } });
    h.identityClient.getAcademicYears.mockResolvedValue([{ yearId: 'ay-2083', name: RENAMED }, { yearId: 'ay-2082', name: '2082' }]);

    const preview = await h.service.previewInvoice(SCHOOL_ID, dto({ studentId: S2, academicYear: RENAMED, feeStructureIds: ['fs-kit'] }), ctx);

    expect(preview.blockers).toEqual([]);
  });

  it('a fee an agreement bill priced before the rename is not billed again as standard', async () => {
    const h = renamed(harness({
      invoices: {
        [S2]: [invoice(S2, {
          invoiceId: 'inv-agreement',
          agreementChainId: 'chain-old',
          fees: [],
          lineItems: [{ agreementId: 'agr-old', suppressedFeeStructureIds: ['fs-kit'] }],
        })],
      },
    }));

    const preview = await h.service.previewInvoice(SCHOOL_ID, dto({ studentId: S2, academicYear: RENAMED, feeStructureIds: ['fs-kit'] }), ctx);

    expect(preview.blockers).toEqual([expect.objectContaining({ code: 'FEE_PRICED_BY_AGREEMENT', invoiceId: 'inv-agreement' })]);
  });

  it('a fee billed as standard before the rename is not billed again through an agreement', async () => {
    const h = renamed(harness({
      invoices: { [S3]: [invoice(S3, { invoiceId: 'inv-std', fees: ['fs-kit'] })] },
      agreements: { [S3]: { ...AGREEMENT, coveredFeeTypes: ['miscellaneous'] } },
    }));

    const preview = await h.service.previewInvoice(SCHOOL_ID, dto({ studentId: S3, academicYear: RENAMED, feeStructureIds: ['fs-kit'] }), ctx);

    expect(preview.blockers).toEqual([expect.objectContaining({ invoiceId: 'inv-std' })]);
  });

  // Enrollment bills written before the year's name was stored carry its id.
  it.each([['2083'], [RENAMED]])('a bill holding the year id blocks the annual fee, the year named %s', async (name) => {
    const h = harness({ invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-id', academicYear: 'ay-2083', fees: ['fs-kit'] })] } });
    h.identityClient.getAcademicYears.mockResolvedValue([{ yearId: 'ay-2083', name }]);

    const preview = await h.service.previewInvoice(SCHOOL_ID, dto({ studentId: S2, academicYear: name, feeStructureIds: ['fs-kit'] }), ctx);

    expect(preview.blockers).toEqual([expect.objectContaining({ code: 'DUPLICATE_PERIOD', invoiceId: 'inv-id' })]);
  });

  it('a bulk run skips the student as a duplicate', async () => {
    const h = renamed(billedBeforeRename());
    const selection = { selectionMode: 'students' as const, studentIds: [S2], feeStructureIds: ['fs-kit'], academicYear: RENAMED };

    const run = await h.service.generateBulk(SCHOOL_ID, { ...selection, dueDate: '2026-12-01' }, ctx);

    expect(run.skippedStudents).toEqual([{ studentId: S2, reason: 'duplicate', invoiceId: 'inv-old' }]);
    expect(h.written()).toHaveLength(0);
  });
});

describe('bulkPreview detail rows name the student', () => {
  it('carries the roster name and student number, and omits what the roster lacks', async () => {
    const h = harness();

    const res = await h.service.bulkPreview(
      SCHOOL_ID,
      {
        selectionMode: 'students',
        studentIds: [S1, S2, S4],
        feeStructureIds: ['fs-tuition'],
        billingPeriod: 'First Term',
        academicYear: '2083',
        detail: 'lines',
      },
      ctx,
    );
    const rows = Object.fromEntries((res.students as any[]).map(r => [r.studentId, r]));

    expect(rows[S1]).toMatchObject({ studentName: 'Aarav Sharma', studentNumber: 'STU-001' });
    expect(rows[S2]).toMatchObject({ studentName: 'Bina Thapa' });
    expect(rows[S2]).not.toHaveProperty('studentNumber');
    expect(rows[S4]).not.toHaveProperty('studentName');
    expect(h.identityClient.getStudentDirectoryBySchool).toHaveBeenCalledTimes(1);
  });
});

describe('Wave 2C — #553 structured DUPLICATE_ONE_TIME, #554 unpriceableCount, #1553 enrollment guard', () => {
  it('#553: single generate throws 400 carrying the same DUPLICATE_ONE_TIME blocker as preview', async () => {
    const h = harness({
      invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-adm', invoiceNumber: 'INV-ADM-1', billingPeriod: 'First Term', fees: ['fs-admission'] })] },
    });
    const dto = {
      studentId: S2,
      feeStructureIds: ['fs-admission'],
      billingPeriod: 'Second Term',
      academicYear: '2083',
      dueDate: '2026-12-01',
    };
    const preview = await h.service.previewInvoice(SCHOOL_ID, dto, ctx);
    expect(preview.blockers).toHaveLength(1);
    expect(preview.blockers[0]).toMatchObject({
      code: 'DUPLICATE_ONE_TIME',
      invoiceId: 'inv-adm',
      invoiceNumber: 'INV-ADM-1',
      feeStructureIds: ['fs-admission'],
    });

    let caught: any;
    try {
      await h.service.generate(SCHOOL_ID, dto, ctx);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect(caught.getStatus()).toBe(400);
    expect(caught.getResponse()).toEqual(preview.blockers[0]);
  });

  it('#1553: generate with enrollmentId still enforces the one-time fee duplicate guard', async () => {
    const h = harness({
      invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-bulk-adm', invoiceNumber: 'INV-BULK-1', billingPeriod: 'First Term', fees: ['fs-admission'] })] },
    });
    await expect(
      h.service.generate(
        SCHOOL_ID,
        {
          studentId: S2,
          feeStructureIds: ['fs-admission'],
          billingPeriod: 'Enrollment',
          academicYear: '2083',
          dueDate: '2026-12-01',
          enrollmentId: 'enr-new-1',
        },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 400, response: expect.objectContaining({ code: 'DUPLICATE_ONE_TIME' }) });
  });

  it('#554: bulkPreview detail=lines excludes unavailable students from eligibleCount and reports unpriceableCount', async () => {
    const h = harness();
    // Force S2 resolution to fail so its detail=lines row becomes `unavailable`
    const origQuery = h.dynamoDBClient.queryGSI.getMockImplementation();
    h.dynamoDBClient.queryGSI.mockImplementation(async (client: any, idx: any, pk: any, ...rest: any[]) => {
      if (typeof pk === 'string' && pk.includes(S2)) {
        throw new Error('simulated read failure');
      }
      return origQuery ? origQuery(client, idx, pk, ...rest) : { items: [], hasMore: false };
    });

    const res = await h.service.bulkPreview(
      SCHOOL_ID,
      {
        selectionMode: 'students',
        studentIds: [S1, S2],
        feeStructureIds: ['fs-tuition'],
        billingPeriod: 'First Term',
        academicYear: '2083',
        detail: 'lines',
      },
      ctx,
    );
    const rows = Object.fromEntries((res.students as any[]).map(r => [r.studentId, r]));
    expect(rows[S1].status).toBe('billable');
    expect(rows[S2].status).toBe('unavailable');
    expect(res.unpriceableCount).toBe(1);
    expect(res.eligibleCount).toBe(1);
  });
});

describe('the invoice reads behind billing count only the billing school (review of #2509)', () => {
  const OTHER = 'other-school-uuid';

  it('billable-fees: the school\'s own invoice shows as billed, another school\'s does not', async () => {
    const own = harness({ invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-own', schoolId: SCHOOL_ID, billingPeriod: 'First Term', fees: ['fs-tuition'] })] } });
    const ownFees = await own.service.getBillableFees(SCHOOL_ID, S2, { academicYear: '2083', billingPeriod: 'First Term' }, ctx);
    expect(ownFees.fees.find(f => f.feeStructureId === 'fs-tuition')?.billed).toMatchObject({ invoiceId: 'inv-own' });

    const other = harness({ invoices: { [S2]: [invoice(S2, { invoiceId: 'inv-other', schoolId: OTHER, billingPeriod: 'First Term', fees: ['fs-tuition'] })] } });
    const otherFees = await other.service.getBillableFees(SCHOOL_ID, S2, { academicYear: '2083', billingPeriod: 'First Term' }, ctx);
    expect(otherFees.fees.find(f => f.feeStructureId === 'fs-tuition')).not.toHaveProperty('billed');
  });

  it('single generate: a one-time fee billed at this school blocks, at another school it does not', async () => {
    const body = dto({ feeStructureIds: ['fs-admission'] });
    const own = harness({ invoices: { [S1]: [invoice(S1, { invoiceId: 'inv-own', schoolId: SCHOOL_ID, billingPeriod: 'Admission', fees: ['fs-admission'] })] } });
    expect((await own.service.previewInvoice(SCHOOL_ID, body, ctx)).blockers).toEqual([
      expect.objectContaining({ code: 'DUPLICATE_ONE_TIME', invoiceId: 'inv-own' }),
    ]);

    const other = harness({ invoices: { [S1]: [invoice(S1, { invoiceId: 'inv-other', schoolId: OTHER, billingPeriod: 'Admission', fees: ['fs-admission'] })] } });
    expect((await other.service.previewInvoice(SCHOOL_ID, body, ctx)).blockers).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'DUPLICATE_ONE_TIME' })]),
    );
  });

  it('single generate period duplicate: with invoices at both schools, the billing school\'s own one comes back', async () => {
    const h = harness({ invoices: { [S1]: [
      invoice(S1, { invoiceId: 'inv-other', schoolId: OTHER, billingPeriod: 'First Term', fees: ['fs-tuition'] }),
      invoice(S1, { invoiceId: 'inv-own', schoolId: SCHOOL_ID, billingPeriod: 'First Term', fees: ['fs-tuition'] }),
    ] } });
    await expect(h.service.findDuplicateInvoice(SCHOOL_ID, S1, ['fs-tuition'], 'First Term', ctx)).resolves.toMatchObject({ invoiceId: 'inv-own' });

    const onlyOther = harness({ invoices: { [S1]: [invoice(S1, { invoiceId: 'inv-other', schoolId: OTHER, billingPeriod: 'First Term', fees: ['fs-tuition'] })] } });
    await expect(onlyOther.service.findDuplicateInvoice(SCHOOL_ID, S1, ['fs-tuition'], 'First Term', ctx)).resolves.toBeNull();
  });

  it('single generate: nobody is billed twice for a period, including against an older invoice with no school saved', async () => {
    const body = dto();
    const row = (invoiceId: string, schoolId?: string) => invoice(S1, { invoiceId, ...(schoolId ? { schoolId } : {}), billingPeriod: 'First Term', fees: ['fs-tuition'] });
    for (const [label, existing] of [['own school', row('inv-own', SCHOOL_ID)], ['no school saved', row('inv-legacy')]] as const) {
      const h = harness({ invoices: { [S1]: [existing] } });
      expect(existing.schoolId).toBe(label === 'own school' ? SCHOOL_ID : undefined);
      expect((await h.service.previewInvoice(SCHOOL_ID, body, ctx)).blockers).toEqual([
        expect.objectContaining({ code: 'DUPLICATE_PERIOD', invoiceId: existing.invoiceId }),
      ]);
      await expect(h.service.generate(SCHOOL_ID, body, ctx)).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'DUPLICATE_PERIOD', invoiceId: existing.invoiceId }),
      });
    }

    const other = harness({ invoices: { [S1]: [row('inv-other', OTHER)] } });
    expect((await other.service.previewInvoice(SCHOOL_ID, body, ctx)).blockers).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'DUPLICATE_PERIOD' })]),
    );
  });

  it('bulk worker agreement chain: a fee priced by an earlier agreement at this school is refused, at another school it is not', async () => {
    const body = { ...dto({ feeStructureIds: ['fs-tuition'] }), preAllocatedInvoiceNumber: 'INV-1', cachedSchoolName: 'S', cachedCurrency: 'NPR' };
    const row = (invoiceId: string, schoolId: string) => invoice(S1, {
      invoiceId, schoolId, billingPeriod: 'First Term', agreementChainId: 'agr-old', fees: [],
      lineItems: [{ feeStructureId: 'synthetic', agreementId: 'agr-old', suppressedFeeStructureIds: ['fs-tuition'] }],
    });
    const own = harness({ invoices: { [S1]: [row('inv-own', SCHOOL_ID)] } });
    await expect(own.service.generateForBulkWorker(SCHOOL_ID, body, ctx)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'FEE_PRICED_BY_AGREEMENT', invoiceId: 'inv-own' }),
    });

    const other = harness({ invoices: { [S1]: [row('inv-other', OTHER)] } });
    await expect(other.service.generateForBulkWorker(SCHOOL_ID, body, ctx)).resolves.toBeDefined();
  });

  it('agreement chain: a fee priced by an earlier agreement at this school blocks, at another school it does not', async () => {
    const body = dto({ feeStructureIds: ['fs-tuition'] });
    const row = (invoiceId: string, schoolId: string) => invoice(S1, {
      invoiceId, schoolId, billingPeriod: 'First Term', agreementChainId: 'agr-old', fees: [],
      lineItems: [{ feeStructureId: 'synthetic', agreementId: 'agr-old', suppressedFeeStructureIds: ['fs-tuition'] }],
    });
    const own = harness({ invoices: { [S1]: [row('inv-own', SCHOOL_ID)] } });
    const ownPreview = await own.service.previewInvoice(SCHOOL_ID, body, ctx);
    expect(ownPreview.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ invoiceId: 'inv-own' })]));

    const other = harness({ invoices: { [S1]: [row('inv-other', OTHER)] } });
    const otherPreview = await other.service.previewInvoice(SCHOOL_ID, body, ctx);
    expect(otherPreview.blockers).not.toEqual(expect.arrayContaining([expect.objectContaining({ invoiceId: 'inv-other' })]));
  });
});

// Finance switches refuse when the flag store has never been read; these specs run on an empty, known store.
const savedFinanceFlags = process.env.CORE_FLAGS_JSON;
beforeAll(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); });
afterAll(() => { if (savedFinanceFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedFinanceFlags; });

describe('a bill takes the year id, and the name the year has now', () => {
  const YEAR = { yearId: 'ay-2083', name: '2083-academic-year', shortName: 'Y83' };
  const asked = async (academicYear: string) => {
    const h = harness();
    h.identityClient.getAcademicYears.mockResolvedValue([YEAR]);
    return h.service.inBillingYear(SCHOOL_ID, dto({ academicYear }), ctx);
  };

  it.each([
    ['its name', YEAR.name],
    ['its id', YEAR.yearId],
    ['its short name', 'y83'],
  ])('resolves the year from %s', async (_how, label) => {
    expect(await asked(label)).toMatchObject({ academicYear: YEAR.name, academicYearId: YEAR.yearId });
  });

  it('resolves the name the fees still carry from before a rename', async () => {
    const h = harness({ catalog: [{ ...ALL_FEES['fs-tuition'], academicYearId: YEAR.yearId }] });
    h.identityClient.getAcademicYears.mockResolvedValue([YEAR]);

    expect(await h.service.inBillingYear(SCHOOL_ID, dto({ academicYear: '2083' }), ctx))
      .toMatchObject({ academicYear: YEAR.name, academicYearId: YEAR.yearId });
  });

  it('refuses a year the school does not have', async () => {
    await expect(asked('1999')).rejects.toMatchObject({ response: { code: 'ACADEMIC_YEAR_NOT_FOUND' } });
  });

  it('leaves the request as sent when the years cannot be read', async () => {
    const h = harness();
    h.identityClient.getAcademicYears.mockResolvedValue(null);
    const body = dto({ academicYear: '1999' });

    expect(await h.service.inBillingYear(SCHOOL_ID, body, ctx)).toBe(body);
  });

  it('writes both on the invoice', async () => {
    const h = harness();
    const body = await h.service.inBillingYear(SCHOOL_ID, dto({ academicYear: 'ay-2083' }), ctx);

    await h.service.generate(SCHOOL_ID, body, ctx);

    expect(h.written()[0]).toMatchObject({ academicYear: '2083', academicYearId: 'ay-2083' });
  });
});

describe('older bills show under the name their year has now', () => {
  const YEAR = { yearId: 'ay-2083', name: '2083-academic-year', shortName: 'Y83' };
  const setup = () => {
    const h = harness({ catalog: [{ ...ALL_FEES['fs-kit'], academicYearId: YEAR.yearId }] });
    h.identityClient.getAcademicYears.mockResolvedValue([YEAR, { yearId: 'ay-2082', name: '2082' }]);
    return h;
  };
  const bill = (academicYear: string, feeStructureId = 'fs-kit') => ({ academicYear, lineItems: [{ feeStructureId }] });
  const shown = async (stored: { academicYear: string; lineItems: Array<{ feeStructureId: string }> }) =>
    (await setup().service.inCurrentYearNames(SCHOOL_ID, [stored], ctx))[0].academicYear;

  it.each([
    ['the year id', 'ay-2083'],
    ['the short name', 'Y83'],
    ['the name from before the rename, traced through its fee', '2083'],
  ])('a bill holding %s', async (_what, stored) => {
    expect(await shown(bill(stored))).toBe(YEAR.name);
  });

  it("keeps another year's name, and a label nothing traces", async () => {
    expect(await shown(bill('2082'))).toBe('2082');
    expect(await shown(bill('1999', 'no-such-fee'))).toBe('1999');
  });

  it('filters by every label the year is stored under, not another year', async () => {
    const h = setup();
    (h.feeStructuresService as any).yearLabels = jest.fn().mockResolvedValue(['2083', '2082']);

    expect(await h.service.yearLabels(SCHOOL_ID, YEAR.name, ctx)).toEqual([YEAR.name, YEAR.yearId, 'Y83', '2083']);
  });

  it('the list reads all of those labels', async () => {
    const h = setup();

    await h.service.list(SCHOOL_ID, ctx, { academicYear: YEAR.name, academicYearLabels: [YEAR.name, '2083'] });

    const call = h.dynamoDBClient.queryGSI.mock.calls.find((c: any[]) => String(c[5]).includes('academicYear'))!;
    expect(call[5]).toContain(
      '(academicYearId IN (:academicYear0, :academicYear1) OR (attribute_not_exists(academicYearId) AND academicYear IN (:academicYear0, :academicYear1)))',
    );
    expect(call[6]).toMatchObject({ ':academicYear0': YEAR.name, ':academicYear1': '2083' });
  });

  it("names a bill by its own year id, even when another year has taken its stored name", async () => {
    const h = setup();
    h.identityClient.getAcademicYears.mockResolvedValue([YEAR, { yearId: 'ay-2084', name: '2083' }]);

    const [shownBill] = await h.service.inCurrentYearNames(SCHOOL_ID, [{ academicYear: '2083', academicYearId: YEAR.yearId }], ctx);

    expect(shownBill.academicYear).toBe(YEAR.name);
  });

  it('the list answer carries the year id the name is read from', () => {
    const entity = { invoiceId: 'i', academicYear: '2083', academicYearId: YEAR.yearId, lineItems: [], status: 'draft' };

    expect(invoiceEntityToDto(entity as any).academicYearId).toBe(YEAR.yearId);
  });
});

describe('a sync bulk run keeps the year id', () => {
  it('writes it on the bill', async () => {
    const h = harness();

    await h.service.generateBulk(
      SCHOOL_ID,
      { selectionMode: 'students', studentIds: [S2], feeStructureIds: ['fs-tuition'], academicYear: '2083', academicYearId: 'ay-2083', billingPeriod: 'First Term', dueDate: '2026-12-01' } as any,
      ctx,
    );

    expect(h.written()[0]).toMatchObject({ academicYearId: 'ay-2083' });
  });
});

describe('a bulk job bill keeps the year id', () => {
  it('writes it on the bill', async () => {
    const h = harness();

    await h.service.generateForBulkWorker(
      SCHOOL_ID,
      dto({ studentId: S2, academicYearId: 'ay-2083', preAllocatedInvoiceNumber: 'INV-1', cachedSchoolName: 'School', cachedCurrency: 'NPR' }),
      ctx,
    );

    expect(h.written()[0]).toMatchObject({ academicYearId: 'ay-2083' });
  });
});

describe('issue date is the school\'s day, not the UTC day', () => {
  // 00:15 on 16 Dec in Kathmandu, 18:30 on 15 Dec in UTC.
  beforeEach(() => jest.useFakeTimers({ now: new Date('2026-12-15T18:30:00Z'), advanceTimers: true }));
  afterEach(() => jest.useRealTimers());

  it('one student', async () => {
    const h = harness();
    await h.service.generate(SCHOOL_ID, dto(), ctx);
    expect(h.written()[0].issuedDate).toBe('2026-12-16');
  });

  it('bulk job', async () => {
    const h = harness();
    await h.service.generateForBulkWorker(
      SCHOOL_ID,
      dto({ preAllocatedInvoiceNumber: 'INV-NEW', cachedSchoolName: 'Saraswati School', cachedCurrency: 'NPR' }),
      ctx,
    );
    expect(h.written()[0].issuedDate).toBe('2026-12-16');
  });
});
