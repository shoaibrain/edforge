/**
 * invoiceResponseSchema — gradeLevel + gradeLevelResolutionStatus
 *
 * Sprint A.1 Codex round-2: pins the shared contract that both
 * snapshot fields are valid optional fields on the Invoice DTO.
 * Other services that consume `Invoice` (AdminWeb, edforge-saas-
 * frontend's finance MFE) can deserialize new + old shapes
 * compatibly.
 */

import {
  invoiceResponseSchema,
  Invoice,
  bulkGenerateInvoiceSchema,
  generateInvoiceSchema,
  updateInvoiceSchema,
  invoiceTotalsQuerySchema,
  invoiceTotalsResponseSchema,
} from './invoice.schema';

const VALID_BASE: Record<string, unknown> = {
  id: '11111111-1111-4111-8111-111111111111',
  invoiceNumber: 'INV-2026-0001',
  studentAccountId: '22222222-2222-4222-8222-222222222222',
  schoolId: '33333333-3333-4333-8333-333333333333',
  schoolName: 'Test School',
  studentId: '44444444-4444-4444-8444-444444444444',
  studentName: 'Test Student',
  academicYear: '2025-2026',
  lineItems: [],
  subtotal: 1000,
  taxTotal: 0,
  discountTotal: 0,
  grandTotal: 1000,
  amountPaid: 0,
  amountDue: 1000,
  currency: 'NPR',
  dueDate: '2026-08-15',
  issuedDate: '2026-07-15',
  status: 'issued',
  createdAt: '2026-07-15T00:00:00Z',
  updatedAt: '2026-07-15T00:00:00Z',
};

describe('invoiceResponseSchema — Sprint A.1 grade snapshot fields', () => {
  it('accepts gradeLevel + gradeLevelResolutionStatus when both are set (post-A.1 resolved row)', () => {
    const parsed: Invoice = invoiceResponseSchema.parse({
      ...VALID_BASE,
      gradeLevel: '4',
      gradeLevelResolutionStatus: 'resolved',
    });
    expect(parsed.gradeLevel).toBe('4');
    expect(parsed.gradeLevelResolutionStatus).toBe('resolved');
  });

  it('accepts gradeLevelResolutionStatus=unresolved with gradeLevel undefined (sparse "Unknown" row)', () => {
    const parsed = invoiceResponseSchema.parse({
      ...VALID_BASE,
      gradeLevelResolutionStatus: 'unresolved',
    });
    expect(parsed.gradeLevel).toBeUndefined();
    expect(parsed.gradeLevelResolutionStatus).toBe('unresolved');
  });

  it('accepts both fields absent (back-compat with pre-A.1 rows before backfill)', () => {
    const parsed = invoiceResponseSchema.parse(VALID_BASE);
    expect(parsed.gradeLevel).toBeUndefined();
    expect(parsed.gradeLevelResolutionStatus).toBeUndefined();
  });

  it('rejects an unknown gradeLevelResolutionStatus value (closed enum)', () => {
    expect(() =>
      invoiceResponseSchema.parse({
        ...VALID_BASE,
        gradeLevelResolutionStatus: 'pending', // not in the enum
      }),
    ).toThrow();
  });

  it('Sprint C Phase 1 — invoiceLineItemSchema accepts isCustom flag', () => {
    const parsed = invoiceResponseSchema.parse({
      ...VALID_BASE,
      lineItems: [
        {
          id: '55555555-5555-4555-8555-555555555555',
          feeStructureId: '66666666-6666-4666-8666-666666666666',
          description: 'Annual picnic — voluntary',
          amount: 500,
          quantity: 1,
          discount: 0,
          taxRate: 0,
          taxAmount: 0,
          total: 500,
          isCustom: true,
        },
      ],
    });
    expect(parsed.lineItems[0].isCustom).toBe(true);
  });
});

describe('bulkGenerateInvoiceSchema — Sprint C Phase 1 refactor + new optional fields', () => {
  const BULK_BASE = {
    academicYear: '2025-2026',
    feeStructureIds: ['77777777-7777-4777-8777-777777777777'],
    dueDate: '2026-08-15',
  };
  const STUDENT_ID = '88888888-8888-4888-8888-888888888888';

  it("accepts selectionMode='students' with studentIds[]", () => {
    const parsed = bulkGenerateInvoiceSchema.parse({
      ...BULK_BASE,
      selectionMode: 'students',
      studentIds: [STUDENT_ID],
    });
    expect(parsed.selectionMode).toBe('students');
  });

  it("accepts selectionMode='grades' with gradeLevels[]", () => {
    const parsed = bulkGenerateInvoiceSchema.parse({
      ...BULK_BASE,
      selectionMode: 'grades',
      gradeLevels: ['4', '5'],
    });
    expect(parsed.selectionMode).toBe('grades');
  });

  it('accepts legacy flat shape (no selectionMode, studentIds[] required)', () => {
    const parsed = bulkGenerateInvoiceSchema.parse({
      ...BULK_BASE,
      studentIds: [STUDENT_ID],
    });
    expect(parsed.studentIds).toEqual([STUDENT_ID]);
    expect(parsed.selectionMode).toBeUndefined();
  });

  it("rejects selectionMode='grades' with empty/missing gradeLevels (refine)", () => {
    expect(() =>
      bulkGenerateInvoiceSchema.parse({
        ...BULK_BASE,
        selectionMode: 'grades',
        gradeLevels: [],
      }),
    ).toThrow();
    expect(() =>
      bulkGenerateInvoiceSchema.parse({
        ...BULK_BASE,
        selectionMode: 'grades',
      }),
    ).toThrow();
  });

  it("rejects selectionMode='students' with empty studentIds (refine)", () => {
    expect(() =>
      bulkGenerateInvoiceSchema.parse({
        ...BULK_BASE,
        selectionMode: 'students',
        studentIds: [],
      }),
    ).toThrow();
  });

  it('accepts customLineItems[] (≤10), each with name, amount≥0 and a revenue type', () => {
    const parsed = bulkGenerateInvoiceSchema.parse({
      ...BULK_BASE,
      studentIds: [STUDENT_ID],
      customLineItems: [
        { name: 'Annual picnic', amount: 500, feeType: 'miscellaneous' },
        { name: 'Lab refurb', amount: 0, feeType: 'lab' }, // amount 0 valid (operator surfaces it; service may filter via skipZeroTotal)
      ],
    });
    expect(parsed.customLineItems).toHaveLength(2);
  });

  /**
   * The rejection cases assert WHICH rule fired, not merely that parsing
   * threw. When `feeType` became required, the cap and negative-amount cases
   * kept passing only because every literal now lacked `feeType` — they would
   * have stayed green with the cap or the `min(0)` deleted.
   */
  function issuesFor(customLineItems: unknown) {
    const res = bulkGenerateInvoiceSchema.safeParse({ ...BULK_BASE, studentIds: [STUDENT_ID], customLineItems });
    return res.success ? [] : res.error.issues.map((i) => ({ path: i.path.join('.'), code: i.code }));
  }

  it('rejects customLineItems with >10 entries (cap)', () => {
    const items = Array.from({ length: 11 }, (_, i) => ({ name: `item-${i}`, amount: 1, feeType: 'miscellaneous' }));
    expect(issuesFor(items)).toEqual([{ path: 'customLineItems', code: 'too_big' }]);
  });

  it('rejects customLineItems with negative amount', () => {
    expect(issuesFor([{ name: 'oops', amount: -50, feeType: 'miscellaneous' }])).toEqual([
      { path: 'customLineItems.0.amount', code: 'too_small' },
    ]);
  });

  it('rejects a custom line with no revenue type', () => {
    expect(issuesFor([{ name: 'Lost library book', amount: 500 }])).toEqual([
      { path: 'customLineItems.0.feeType', code: 'invalid_type' },
    ]);
  });

  it("rejects 'custom' as a revenue type — it classifies nothing", () => {
    expect(issuesFor([{ name: 'Lost library book', amount: 500, feeType: 'custom' }])).toEqual([
      { path: 'customLineItems.0.feeType', code: 'invalid_enum_value' },
    ]);
  });

  it('accepts skipZeroTotal flag', () => {
    const parsed = bulkGenerateInvoiceSchema.parse({
      ...BULK_BASE,
      studentIds: [STUDENT_ID],
      skipZeroTotal: true,
    });
    expect(parsed.skipZeroTotal).toBe(true);
  });
});

describe('invoiceResponseSchema — EPIC-FB agreement provenance + derived isOverdue (FB-0.1/FB-3.2/FB-5.2)', () => {
  /**
   * Back-compat contract: a REAL pre-EPIC-FB invoice captured live from the
   * dev tenant (2026-07-04, GET …/invoices/{id}) must parse byte-identically
   * after the additive schema change. Do not "clean up" this fixture — its
   * exact shape is the regression.
   */
  const LIVE_PRE_FB_INVOICE = {
    id: 'c3fbc27c-5289-4efe-a6d2-061d02c5ec09',
    invoiceNumber: 'INV-420-2605-0585',
    studentAccountId: '919ebb1d-5b1e-426b-8baf-e397105e2da1',
    studentId: '80095d95-3ecf-44c7-bddb-2d9f1876357a',
    studentName: 'Aastha Uraw',
    schoolId: '11111111-1111-4111-8111-000000000009',
    schoolName: 'Espresso English Academy',
    academicYear: 'S1Test-2026-05-',
    lineItems: [
      {
        id: '077bed01-5631-4360-a5c8-814e703c926a',
        feeStructureId: 'eec6260c-613a-4be4-9d4d-a637af50a267',
        feeStructureVersion: 1,
        description: 'Grade 1 Annual School Fee',
        amount: 3000,
        quantity: 1,
        discount: 0,
        taxRate: 0,
        taxType: 'none',
        taxAmount: 0,
        total: 3000,
      },
    ],
    subtotal: 8900,
    taxTotal: 0,
    discountTotal: 0,
    grandTotal: 8900,
    amountPaid: 8900,
    amountDue: 0,
    currency: 'NPR',
    dueDate: '2026-05-24',
    issuedDate: '2026-05-24',
    status: 'paid',
    taxSummary: [{ taxableAmount: 8900, taxRate: 0, taxAmount: 0, taxType: 'none' }],
    gradeLevel: '2',
    gradeLevelResolutionStatus: 'resolved',
    createdAt: '2026-05-24T09:22:34.556Z',
    updatedAt: '2026-06-11T16:04:48.056Z',
  };

  const AGREEMENT_ID = '99999999-9999-4999-8999-999999999999';

  it('back-compat: the live pre-change invoice parses UNCHANGED (no new field required, no value mutated)', () => {
    const parsed = invoiceResponseSchema.parse(LIVE_PRE_FB_INVOICE);
    expect(parsed).toEqual(LIVE_PRE_FB_INVOICE);
    expect(parsed.feeOverrideMode).toBeUndefined();
    expect(parsed.agreementId).toBeUndefined();
    expect(parsed.agreementVersion).toBeUndefined();
    expect(parsed.isOverdue).toBeUndefined();
  });

  it('accepts header-level agreement provenance (feeOverrideMode + agreementId + agreementVersion)', () => {
    const parsed = invoiceResponseSchema.parse({
      ...VALID_BASE,
      feeOverrideMode: 'agreement',
      agreementId: AGREEMENT_ID,
      agreementVersion: 2,
    });
    expect(parsed.feeOverrideMode).toBe('agreement');
    expect(parsed.agreementId).toBe(AGREEMENT_ID);
    expect(parsed.agreementVersion).toBe(2);
  });

  it("accepts feeOverrideMode 'catalog' and rejects unknown modes (closed enum)", () => {
    expect(
      invoiceResponseSchema.safeParse({ ...VALID_BASE, feeOverrideMode: 'catalog' }).success,
    ).toBe(true);
    expect(
      invoiceResponseSchema.safeParse({ ...VALID_BASE, feeOverrideMode: 'override' }).success,
    ).toBe(false);
  });

  it('accepts line-level provenance: agreementId/agreementVersion + suppressedFeeStructureIds + discountRuleId', () => {
    const parsed = invoiceResponseSchema.parse({
      ...VALID_BASE,
      lineItems: [
        {
          id: '55555555-5555-4555-8555-555555555555',
          feeStructureId: '66666666-6666-4666-8666-666666666666',
          description: 'Adhikari family deal (family agreement)',
          amount: 25000,
          quantity: 1,
          discount: 0,
          taxRate: 0,
          taxAmount: 0,
          total: 25000,
          agreementId: AGREEMENT_ID,
          agreementVersion: 1,
          suppressedFeeStructureIds: [
            '77777777-7777-4777-8777-777777777777',
            '88888888-8888-4888-8888-888888888888',
          ],
        },
        {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          feeStructureId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          description: 'Sibling discount (2+ siblings)',
          amount: 0,
          quantity: 1,
          discount: 500,
          taxRate: 0,
          taxAmount: 0,
          total: -500,
          discountRuleId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        },
      ],
    });
    expect(parsed.lineItems[0].agreementId).toBe(AGREEMENT_ID);
    expect(parsed.lineItems[0].suppressedFeeStructureIds).toHaveLength(2);
    expect(parsed.lineItems[1].discountRuleId).toBe('cccccccc-cccc-4ccc-8ccc-cccccccccccc');
  });

  it('rejects malformed provenance values (non-uuid agreementId, non-int agreementVersion)', () => {
    expect(
      invoiceResponseSchema.safeParse({ ...VALID_BASE, agreementId: 'not-a-uuid' }).success,
    ).toBe(false);
    expect(
      invoiceResponseSchema.safeParse({ ...VALID_BASE, agreementVersion: 1.5 }).success,
    ).toBe(false);
  });

  it('accepts the derived isOverdue flag both ways (FB-0.1 read-side, never stored)', () => {
    expect(
      invoiceResponseSchema.parse({ ...VALID_BASE, status: 'partially_paid', isOverdue: true })
        .isOverdue,
    ).toBe(true);
    expect(invoiceResponseSchema.parse({ ...VALID_BASE, isOverdue: false }).isOverdue).toBe(false);
    expect(
      invoiceResponseSchema.safeParse({ ...VALID_BASE, isOverdue: 'yes' }).success,
    ).toBe(false);
  });
});

describe('balance brought forward', () => {
  const single = {
    studentId: '11111111-1111-4111-8111-111111111111',
    academicYear: '2083',
    feeStructureIds: ['22222222-2222-4222-8222-222222222222'],
    dueDate: '2026-11-30',
  };

  it('generate accepts the opt-out, and omits it by default', () => {
    expect(generateInvoiceSchema.parse(single)).not.toHaveProperty('includeBalanceBroughtForward');
    expect(
      generateInvoiceSchema.parse({ ...single, includeBalanceBroughtForward: false }).includeBalanceBroughtForward,
    ).toBe(false);
  });

  it('bulk generate accepts the opt-out', () => {
    const { studentId, ...rest } = single;
    const parsed = bulkGenerateInvoiceSchema.parse({
      ...rest,
      studentIds: [studentId],
      includeBalanceBroughtForward: false,
    });
    expect(parsed.includeBalanceBroughtForward).toBe(false);
  });

  it('generate refuses anything but a boolean', () => {
    expect(generateInvoiceSchema.safeParse({ ...single, includeBalanceBroughtForward: 'no' }).success).toBe(false);
  });

  it('the response carries a positive figure only', () => {
    const field = invoiceResponseSchema.shape.balanceBroughtForward;
    expect(field.safeParse(22550).success).toBe(true);
    expect(field.safeParse(undefined).success).toBe(true);
    expect(field.safeParse(0).success).toBe(false);
    expect(field.safeParse(-1).success).toBe(false);
  });
});


describe('FIN-3.14 — invoice discount and custom-line amounts have at most two decimals', () => {
  const studentId = '00000000-0000-4000-8000-000000000002';
  const fee = '00000000-0000-4000-8000-000000000003';
  const base = { studentId, academicYear: '2083', feeStructureIds: [fee], dueDate: '2026-12-15', billingPeriod: 'Magh' };
  it('accepts paisa and refuses sub-paisa manual discounts', () => {
    expect(generateInvoiceSchema.safeParse({ ...base, discounts: [{ feeStructureId: fee, amount: 10.01 }] }).success).toBe(true);
    expect(generateInvoiceSchema.safeParse({ ...base, discounts: [{ feeStructureId: fee, amount: 10.005 }] }).success).toBe(false);
  });
  it('custom lines: 0 and 12.50 pass, 0.001 does not', () => {
    const line = (amount: number) => ({ ...base, customLineItems: [{ name: 'Lab kit', amount, feeType: 'exam' }] });
    expect(generateInvoiceSchema.safeParse(line(0)).success).toBe(true);
    expect(generateInvoiceSchema.safeParse(line(12.5)).success).toBe(true);
    expect(generateInvoiceSchema.safeParse(line(0.001)).success).toBe(false);
  });
  it('draft discount updates refuse sub-paisa', () => {
    const lineItemId = '00000000-0000-4000-8000-000000000004';
    expect(updateInvoiceSchema.safeParse({ discounts: [{ lineItemId, amount: 5.25 }] }).success).toBe(true);
    expect(updateInvoiceSchema.safeParse({ discounts: [{ lineItemId, amount: 5.255 }] }).success).toBe(false);
  });
});

describe('invoice totals', () => {
  it('query: a status list of known statuses, inclusive date bounds and monthBy', () => {
    const parsed = invoiceTotalsQuerySchema.parse({
      status: 'issued,partially_paid,overdue',
      dueFrom: '2026-04-14',
      dueTo: '2026-05-14',
      monthBy: 'issued',
    });
    expect(parsed.status).toBe('issued,partially_paid,overdue');
    expect(invoiceTotalsQuerySchema.safeParse({ status: 'issued,late' }).success).toBe(false);
    expect(invoiceTotalsQuerySchema.safeParse({ dueFrom: '14/04/2026' }).success).toBe(false);
    expect(invoiceTotalsQuerySchema.safeParse({ monthBy: 'paid' }).success).toBe(false);
  });

  it('response: figures, every status, month bounds and billing periods', () => {
    const figure = { count: 1, billed: 1500, collected: 500, owed: 1000 };
    const zero = { count: 0, billed: 0, collected: 0, owed: 0 };
    const parsed = invoiceTotalsResponseSchema.parse({
      schoolId: '33333333-3333-4333-8333-333333333333',
      asOf: '2026-05-20',
      calendarSystem: 'bikram_sambat',
      monthBy: 'due',
      ...figure,
      byStatus: [{ status: 'partially_paid', ...figure }, { status: 'draft', ...zero }],
      open: figure,
      late: zero,
      byMonth: [{ month: '2083-02', startDate: '2026-05-15', endDate: '2026-06-14', ...figure }],
      byPeriod: [{ billingPeriodKey: 'jestha 2083', gradeLevel: '4', invoices: 1, students: 1, drafts: 0 }],
      truncated: false,
    });
    expect(parsed.byPeriod[0].gradeLevel).toBe('4');
    expect(invoiceTotalsResponseSchema.safeParse({ ...parsed, calendarSystem: 'hijri' }).success).toBe(false);
    expect(invoiceTotalsResponseSchema.safeParse({ ...parsed, byStatus: [{ status: 'late', ...zero }] }).success).toBe(false);
  });
});

describe('a charge-only bill', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const lines = [{ name: 'School picnic', amount: 500, feeType: 'miscellaneous' }];
  const single = { studentId: id, academicYear: '2025-2026', feeStructureIds: [] };
  const bulk = { studentIds: [id], academicYear: '2025-2026', feeStructureIds: [] };

  it.each([[generateInvoiceSchema, single], [bulkGenerateInvoiceSchema, bulk]] as const)(
    'needs a charge and a billing period',
    (schema, base) => {
      expect(schema.safeParse({ ...base, billingPeriod: 'April', customLineItems: lines }).success).toBe(true);
      expect(schema.safeParse({ ...base, billingPeriod: 'April' }).success).toBe(false);
      expect(schema.safeParse({ ...base, customLineItems: lines }).success).toBe(false);
      expect(schema.safeParse({ ...base, billingPeriod: ' ', customLineItems: lines }).success).toBe(false);
    },
  );
});
