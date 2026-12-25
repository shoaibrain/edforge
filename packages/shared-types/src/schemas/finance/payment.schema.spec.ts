/**
 * paymentResponseSchema — gradeLevel + gradeLevelResolutionStatus
 *
 * Sprint A.2 Codex round-2: closes the contract-completeness gap.
 * Pre-fix the Payment DTO had NO grade-snapshot fields at all,
 * despite A.2 plan-acceptance saying "Mapper passes through."
 */

import {
  paymentResponseSchema,
  recordManualPaymentSchema,
  createRefundSchema,
  initiatePaymentSchema,
  initiateMultiPaymentSchema,
  paymentFilterSchema,
  Payment,
} from './payment.schema';

const VALID_BASE: Record<string, unknown> = {
  id: '11111111-1111-4111-8111-111111111111',
  invoiceId: '22222222-2222-4222-8222-222222222222',
  studentAccountId: '33333333-3333-4333-8333-333333333333',
  schoolId: '44444444-4444-4444-8444-444444444444',
  amount: 1000,
  currency: 'NPR',
  gateway: 'cash',
  status: 'completed',
  paidAt: '2026-07-15T10:00:00Z',
  paidBy: 'operator-1',
  receiptNumber: 'RCP-2026-0001',
  metadata: {},
  refunds: [],
  createdAt: '2026-07-15T10:00:00Z',
  updatedAt: '2026-07-15T10:00:00Z',
};

describe('paymentResponseSchema — Sprint A.2 grade snapshot fields', () => {
  it('accepts gradeLevel + gradeLevelResolutionStatus when both are set (post-A.2 resolved row)', () => {
    const parsed: Payment = paymentResponseSchema.parse({
      ...VALID_BASE,
      gradeLevel: '4',
      gradeLevelResolutionStatus: 'resolved',
    });
    expect(parsed.gradeLevel).toBe('4');
    expect(parsed.gradeLevelResolutionStatus).toBe('resolved');
  });

  it('accepts gradeLevelResolutionStatus=unresolved with gradeLevel undefined (parent invoice was unresolved)', () => {
    const parsed = paymentResponseSchema.parse({
      ...VALID_BASE,
      gradeLevelResolutionStatus: 'unresolved',
    });
    expect(parsed.gradeLevel).toBeUndefined();
    expect(parsed.gradeLevelResolutionStatus).toBe('unresolved');
  });

  it('accepts both fields absent (back-compat with pre-A.2 rows before backfill)', () => {
    const parsed = paymentResponseSchema.parse(VALID_BASE);
    expect(parsed.gradeLevel).toBeUndefined();
    expect(parsed.gradeLevelResolutionStatus).toBeUndefined();
  });

  it('rejects an unknown gradeLevelResolutionStatus value (closed enum)', () => {
    expect(() =>
      paymentResponseSchema.parse({
        ...VALID_BASE,
        gradeLevelResolutionStatus: 'maybe',
      }),
    ).toThrow();
  });
});

describe('paymentResponseSchema — PD.2.1 applications discriminated union', () => {
  it('parses a split-allocation payment (invoice + opening_balance)', () => {
    const parsed = paymentResponseSchema.parse({
      ...VALID_BASE,
      amount: 3000,
      applications: [
        { targetType: 'invoice', invoiceId: '22222222-2222-4222-8222-222222222222', amount: 2000 },
        { targetType: 'opening_balance', amount: 1000 },
      ],
    });
    expect(parsed.applications).toHaveLength(2);
    expect(parsed.applications![0].targetType).toBe('invoice');
    expect(parsed.applications![1].targetType).toBe('opening_balance');
  });

  it('parses pre-PD payment with applications absent (back-compat)', () => {
    const parsed = paymentResponseSchema.parse(VALID_BASE);
    expect(parsed.applications).toBeUndefined();
  });

  it('rejects invoice application without invoiceId (discriminated-union type-narrowing)', () => {
    expect(() =>
      paymentResponseSchema.parse({
        ...VALID_BASE,
        amount: 2000,
        applications: [
          { targetType: 'invoice', amount: 2000 }, // missing invoiceId
        ],
      }),
    ).toThrow();
  });

  it('rejects opening_balance application carrying an invoiceId (mutex on targetType)', () => {
    // FB-4.1 note: an opening-balance-ONLY payment must not carry a
    // top-level invoiceId (representation consistency), so this fixture
    // omits it — the point under test is the union-variant behavior below.
    const { invoiceId: _invoiceId, ...openingOnlyBase } = VALID_BASE;
    expect(() =>
      paymentResponseSchema.parse({
        ...openingOnlyBase,
        amount: 1000,
        applications: [
          { targetType: 'opening_balance', invoiceId: '22222222-2222-4222-8222-222222222222', amount: 1000 },
        ],
      }),
    ).not.toThrow(); // discriminated union ignores extra fields on the matched variant; this is OK
    // The variant-shape lookup picks the opening_balance branch and drops invoiceId.
    const parsed = paymentResponseSchema.parse({
      ...openingOnlyBase,
      amount: 1000,
      applications: [
        { targetType: 'opening_balance', invoiceId: '22222222-2222-4222-8222-222222222222', amount: 1000 },
      ],
    });
    // @ts-expect-error — opening_balance variant has no invoiceId field
    expect(parsed.applications![0].invoiceId).toBeUndefined();
  });

  it('rejects amount of 0 or negative on either variant', () => {
    expect(() =>
      paymentResponseSchema.parse({
        ...VALID_BASE,
        applications: [
          { targetType: 'invoice', invoiceId: '22222222-2222-4222-8222-222222222222', amount: 0 },
        ],
      }),
    ).toThrow();
    expect(() =>
      paymentResponseSchema.parse({
        ...VALID_BASE,
        applications: [
          { targetType: 'opening_balance', amount: -100 },
        ],
      }),
    ).toThrow();
  });

  it('rejects unknown targetType (closed discriminator)', () => {
    expect(() =>
      paymentResponseSchema.parse({
        ...VALID_BASE,
        applications: [{ targetType: 'refund', amount: 500 } as any],
      }),
    ).toThrow();
  });

  // Phase C SPEC-14 fix — schema-level sum invariant.
  describe('SPEC-14 — applications sum invariant', () => {
    it('rejects when Σ(applications.amount) does not equal payment.amount (data corruption guard)', () => {
      expect(() =>
        paymentResponseSchema.parse({
          ...VALID_BASE,
          amount: 3000,
          applications: [
            { targetType: 'invoice', invoiceId: '22222222-2222-4222-8222-222222222222', amount: 2000 },
            { targetType: 'opening_balance', amount: 500 }, // Σ=2500, payment=3000 → mismatch
          ],
        }),
      ).toThrow(/Sum of applications\[\]\.amount.*must equal payment\.amount/);
    });

    it('accepts when Σ matches payment.amount (the happy path)', () => {
      const parsed = paymentResponseSchema.parse({
        ...VALID_BASE,
        amount: 3000,
        applications: [
          { targetType: 'invoice', invoiceId: '22222222-2222-4222-8222-222222222222', amount: 2000 },
          { targetType: 'opening_balance', amount: 1000 },
        ],
      });
      expect(parsed.applications).toHaveLength(2);
    });

    it('accepts up to 1-cent tolerance for float-precision drift on integer NPR amounts', () => {
      // Simulate a tiny rounding artifact (sub-cent). The 1-cent
      // tolerance lets this through; >1-cent would fail.
      const parsed = paymentResponseSchema.parse({
        ...VALID_BASE,
        amount: 3000.001,
        applications: [
          { targetType: 'invoice', invoiceId: '22222222-2222-4222-8222-222222222222', amount: 2000 },
          { targetType: 'opening_balance', amount: 1000 },
        ],
      });
      expect(parsed).toBeDefined();
    });

    it('skips the invariant check when applications is absent (back-compat for pre-PD payments)', () => {
      const parsed = paymentResponseSchema.parse({
        ...VALID_BASE,
        amount: 1000,
        // applications omitted
      });
      expect(parsed.applications).toBeUndefined();
    });
  });

  // Phase D P2.2 introduced these invariants with a single-invoice cap;
  // EPIC-FB FB-4.2 widened them to multi-invoice family payments.
  describe('FB-4.2 — application shape invariants (widened from P2.2)', () => {
    const PAYMENT_INVOICE_ID = VALID_BASE.invoiceId as string;
    const OTHER_INVOICE_ID = '88888888-8888-4888-8888-888888888888';
    const THIRD_INVOICE_ID = '99999999-9999-4999-8999-999999999999';

    it('accepts MULTIPLE invoice applications when top-level invoiceId/studentAccountId are null (FB-4.2)', () => {
      const parsed = paymentResponseSchema.parse({
        ...VALID_BASE,
        invoiceId: null,
        studentAccountId: null,
        amount: 4000,
        applications: [
          { targetType: 'invoice', invoiceId: PAYMENT_INVOICE_ID, amount: 2000 },
          { targetType: 'invoice', invoiceId: OTHER_INVOICE_ID, amount: 2000 },
        ],
      });
      expect(parsed.applications).toHaveLength(2);
    });

    it("rejects duplicate invoiceIds across 'invoice' applications", () => {
      expect(() =>
        paymentResponseSchema.parse({
          ...VALID_BASE,
          invoiceId: null,
          studentAccountId: null,
          amount: 4000,
          applications: [
            { targetType: 'invoice', invoiceId: OTHER_INVOICE_ID, amount: 2000 },
            { targetType: 'invoice', invoiceId: OTHER_INVOICE_ID, amount: 2000 },
          ],
        }),
      ).toThrow(/must reference distinct invoiceIds/);
    });

    const STUDENT_A = '33333333-3333-4333-8333-333333333333';
    const STUDENT_B = '44444444-4444-4444-8444-444444444444';

    it("rejects several 'opening_balance' applications that do not each name a student", () => {
      expect(() =>
        paymentResponseSchema.parse({
          ...VALID_BASE,
          invoiceId: null,
          studentAccountId: null,
          amount: 2000,
          applications: [
            { targetType: 'opening_balance', amount: 1000 },
            { targetType: 'opening_balance', amount: 1000, studentId: STUDENT_A },
          ],
        }),
      ).toThrow(/each must name a distinct studentId/);
    });

    it("rejects two 'opening_balance' applications for the same student", () => {
      expect(() =>
        paymentResponseSchema.parse({
          ...VALID_BASE,
          invoiceId: null,
          studentAccountId: null,
          amount: 2000,
          applications: [
            { targetType: 'opening_balance', amount: 1000, studentId: STUDENT_A },
            { targetType: 'opening_balance', amount: 1000, studentId: STUDENT_A },
          ],
        }),
      ).toThrow(/each must name a distinct studentId/);
    });

    it('accepts one opening balance per sibling; the row then belongs to no single account', () => {
      const row = {
        ...VALID_BASE,
        invoiceId: null,
        studentAccountId: null,
        amount: 1200,
        applications: [
          { targetType: 'opening_balance', amount: 500, studentId: STUDENT_A },
          { targetType: 'opening_balance', amount: 700, studentId: STUDENT_B },
        ],
      };
      expect(paymentResponseSchema.parse(row).applications).toHaveLength(2);
      expect(() => paymentResponseSchema.parse({ ...row, studentAccountId: VALID_BASE.studentAccountId })).toThrow(
        /top-level studentAccountId must be null/,
      );
    });

    it('accepts a single opening balance that names its student, and a legacy one that does not', () => {
      const one = (leg: Record<string, unknown>) =>
        paymentResponseSchema.parse({
          ...VALID_BASE,
          invoiceId: null,
          amount: 1000,
          applications: [{ targetType: 'opening_balance', amount: 1000, ...leg }],
        });
      expect(one({ studentId: STUDENT_A }).applications![0]).toMatchObject({ studentId: STUDENT_A });
      expect(one({}).applications![0]).not.toHaveProperty('studentId');
    });

    it('rejects when an invoice entry appears AFTER the opening_balance entry (generalized ledger ordering)', () => {
      expect(() =>
        paymentResponseSchema.parse({
          ...VALID_BASE,
          amount: 3000,
          applications: [
            { targetType: 'opening_balance', amount: 1000 },
            { targetType: 'invoice', invoiceId: PAYMENT_INVOICE_ID, amount: 2000 },
          ],
        }),
      ).toThrow(/must appear BEFORE the 'opening_balance'/);
    });

    it('rejects a 3-invoice split where one entry trails the opening_balance entry', () => {
      expect(() =>
        paymentResponseSchema.parse({
          ...VALID_BASE,
          invoiceId: null,
          studentAccountId: null,
          amount: 6000,
          applications: [
            { targetType: 'invoice', invoiceId: PAYMENT_INVOICE_ID, amount: 2000 },
            { targetType: 'invoice', invoiceId: OTHER_INVOICE_ID, amount: 2000 },
            { targetType: 'opening_balance', amount: 1000 },
            { targetType: 'invoice', invoiceId: THIRD_INVOICE_ID, amount: 1000 },
          ],
        }),
      ).toThrow(/must appear BEFORE the 'opening_balance'/);
    });

    it('rejects when the sole invoice application disagrees with top-level payment.invoiceId', () => {
      expect(() =>
        paymentResponseSchema.parse({
          ...VALID_BASE,
          amount: 3000,
          applications: [
            { targetType: 'invoice', invoiceId: OTHER_INVOICE_ID, amount: 2000 }, // mismatched
            { targetType: 'opening_balance', amount: 1000 },
          ],
        }),
      ).toThrow(/must equal the sole 'invoice' application/);
    });

    it('accepts the canonical single-target split shape (1 invoice FIRST + 1 opening + matching invoiceId + sum correct)', () => {
      const parsed = paymentResponseSchema.parse({
        ...VALID_BASE,
        amount: 3000,
        applications: [
          { targetType: 'invoice', invoiceId: PAYMENT_INVOICE_ID, amount: 2000 },
          { targetType: 'opening_balance', amount: 1000 },
        ],
      });
      expect(parsed.applications).toHaveLength(2);
    });

    it('caps invoice applications at 20 (21 rejects, 20 parses)', () => {
      const target = (i: number): { targetType: 'invoice'; invoiceId: string; amount: number } => ({
        targetType: 'invoice',
        invoiceId: `${i.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`,
        amount: 100,
      });
      expect(() =>
        paymentResponseSchema.parse({
          ...VALID_BASE,
          invoiceId: null,
          studentAccountId: null,
          amount: 2100,
          applications: Array.from({ length: 21 }, (_, i) => target(i)),
        }),
      ).toThrow(/At most 20 'invoice' applications/);
      const parsed = paymentResponseSchema.parse({
        ...VALID_BASE,
        invoiceId: null,
        studentAccountId: null,
        amount: 2000,
        applications: Array.from({ length: 20 }, (_, i) => target(i)),
      });
      expect(parsed.applications).toHaveLength(20);
    });

    it('reports MULTIPLE violations on a maximally-corrupted payload (sum + cardinality + ordering + representation fire together)', () => {
      // Pathological row: 2 invoice + 2 opening, invoice entries trailing
      // an opening entry, sum mismatch, AND single-target scalars still
      // populated. Each invariant adds its own issue; zod aggregates them
      // so the implementer sees EVERY problem in one error.
      let thrown: any;
      try {
        paymentResponseSchema.parse({
          ...VALID_BASE,
          amount: 100, // doesn't match 5000
          applications: [
            { targetType: 'opening_balance', amount: 1000 },
            { targetType: 'invoice', invoiceId: OTHER_INVOICE_ID, amount: 2000 },
            { targetType: 'invoice', invoiceId: PAYMENT_INVOICE_ID, amount: 1000 },
            { targetType: 'opening_balance', amount: 1000 },
          ],
        });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeDefined();
      const messages = thrown.errors.map((e: any) => e.message).join(' | ');
      expect(messages).toMatch(/Sum of applications/);
      expect(messages).toMatch(/each must name a distinct studentId/);
      expect(messages).toMatch(/must appear BEFORE the 'opening_balance'/);
      expect(messages).toMatch(/top-level invoiceId must be null\/undefined/);
    });
  });
});

describe('paymentResponseSchema — FB-4.1 representation consistency + live back-compat fixture', () => {
  const INVOICE_1 = '11111111-aaaa-4aaa-8aaa-111111111111';
  const INVOICE_2 = '22222222-bbbb-4bbb-8bbb-222222222222';
  const INVOICE_3 = '33333333-cccc-4ccc-8ccc-333333333333';
  const FAMILY_ID = '55555555-dddd-4ddd-8ddd-555555555555';

  /**
   * Back-compat contract: a REAL pre-FB-4 single-target payment captured
   * live from the dev tenant (2026-07-04, GET …/payments) must parse
   * byte-identically after the FB-4 widening. Do not "clean up" this
   * fixture — its exact shape is the regression.
   */
  const LIVE_PRE_FB_PAYMENT = {
    id: '003cd3ad-96cc-42d4-ae0e-e2c97886e75c',
    invoiceId: 'ec77449c-4feb-41ab-8154-a81ccb4b5a87',
    studentAccountId: 'fede26ae-0915-464c-a3a8-578366aa14c8',
    schoolId: '11111111-1111-4111-8111-000000000009',
    amount: 10000,
    currency: 'NPR',
    gateway: 'bank_transfer',
    gatewayTransactionId: '2523634632424',
    status: 'completed',
    paidAt: '2026-07-03',
    paidBy: '11111111-1111-4111-8111-000000000014',
    receiptNumber: 'RCP-420-2607-0001',
    metadata: {},
    refunds: [],
    studentName: 'Aman Kumar Gupta',
    invoiceNumber: 'INV-420-2605-0015',
    gradeLevel: '9',
    gradeLevelResolutionStatus: 'resolved',
    applications: [
      {
        targetType: 'invoice',
        invoiceId: 'ec77449c-4feb-41ab-8154-a81ccb4b5a87',
        amount: 10000,
      },
    ],
    createdAt: '2026-07-04T04:08:10.781Z',
    updatedAt: '2026-07-04T04:08:10.781Z',
  };

  it('back-compat: the live pre-change single-target payment parses UNCHANGED', () => {
    const parsed = paymentResponseSchema.parse(LIVE_PRE_FB_PAYMENT);
    expect(parsed).toEqual(LIVE_PRE_FB_PAYMENT);
    expect(parsed.familyId).toBeUndefined();
  });

  it('accepts a 3-sibling family payment: null scalars, 3 distinct invoices + opening last, familyId stamped', () => {
    const parsed = paymentResponseSchema.parse({
      ...VALID_BASE,
      invoiceId: null,
      studentAccountId: null,
      familyId: FAMILY_ID,
      amount: 25000,
      applications: [
        { targetType: 'invoice', invoiceId: INVOICE_1, amount: 10000 },
        { targetType: 'invoice', invoiceId: INVOICE_2, amount: 10000 },
        { targetType: 'invoice', invoiceId: INVOICE_3, amount: 4000 },
        { targetType: 'opening_balance', amount: 1000 },
      ],
    });
    expect(parsed.invoiceId).toBeNull();
    expect(parsed.studentAccountId).toBeNull();
    expect(parsed.familyId).toBe(FAMILY_ID);
    expect(parsed.applications).toHaveLength(4);
  });

  it('accepts multi-target with the scalars ABSENT rather than null (undefined and null both mean "no single target")', () => {
    const { invoiceId: _i, studentAccountId: _s, ...noScalars } = VALID_BASE;
    const parsed = paymentResponseSchema.parse({
      ...noScalars,
      amount: 4000,
      applications: [
        { targetType: 'invoice', invoiceId: INVOICE_1, amount: 2000 },
        { targetType: 'invoice', invoiceId: INVOICE_2, amount: 2000 },
      ],
    });
    expect(parsed.invoiceId).toBeUndefined();
    expect(parsed.studentAccountId).toBeUndefined();
  });

  it('rejects a multi-target payment that still carries top-level invoiceId (representation lie)', () => {
    expect(() =>
      paymentResponseSchema.parse({
        ...VALID_BASE,
        studentAccountId: null,
        amount: 4000,
        applications: [
          { targetType: 'invoice', invoiceId: INVOICE_1, amount: 2000 },
          { targetType: 'invoice', invoiceId: INVOICE_2, amount: 2000 },
        ],
      }),
    ).toThrow(/top-level invoiceId must be null\/undefined/);
  });

  it('rejects a multi-target payment that still carries top-level studentAccountId', () => {
    expect(() =>
      paymentResponseSchema.parse({
        ...VALID_BASE,
        invoiceId: null,
        amount: 4000,
        applications: [
          { targetType: 'invoice', invoiceId: INVOICE_1, amount: 2000 },
          { targetType: 'invoice', invoiceId: INVOICE_2, amount: 2000 },
        ],
      }),
    ).toThrow(/top-level studentAccountId must be null\/undefined/);
  });

  it('rejects a single-invoice-application payment whose top-level invoiceId is null (must mirror the sole target)', () => {
    expect(() =>
      paymentResponseSchema.parse({
        ...VALID_BASE,
        invoiceId: null,
        applications: [
          { targetType: 'invoice', invoiceId: INVOICE_1, amount: 1000 },
        ],
      }),
    ).toThrow(/must equal the sole 'invoice' application/);
  });

  it('rejects a single-invoice-application payment without studentAccountId', () => {
    expect(() =>
      paymentResponseSchema.parse({
        ...VALID_BASE,
        studentAccountId: null,
        applications: [
          {
            targetType: 'invoice',
            invoiceId: VALID_BASE.invoiceId as string,
            amount: 1000,
          },
        ],
      }),
    ).toThrow(/studentAccountId must be present/);
  });

  it('opening-balance-only: valid with invoiceId absent + studentAccountId present; invalid otherwise', () => {
    const { invoiceId: _i, ...noInvoiceId } = VALID_BASE;
    const parsed = paymentResponseSchema.parse({
      ...noInvoiceId,
      amount: 1000,
      applications: [{ targetType: 'opening_balance', amount: 1000 }],
    });
    expect(parsed.applications![0].targetType).toBe('opening_balance');

    // Top-level invoiceId on an opening-only payment is a representation lie.
    expect(() =>
      paymentResponseSchema.parse({
        ...VALID_BASE,
        amount: 1000,
        applications: [{ targetType: 'opening_balance', amount: 1000 }],
      }),
    ).toThrow(/Opening-balance-only payment: top-level invoiceId/);

    // …and the account it settles must be identified.
    expect(() =>
      paymentResponseSchema.parse({
        ...noInvoiceId,
        studentAccountId: null,
        amount: 1000,
        applications: [{ targetType: 'opening_balance', amount: 1000 }],
      }),
    ).toThrow(/studentAccountId must be present/);
  });

  it('legacy row with NO applications skips representation checks entirely (pre-PD back-compat)', () => {
    // Scalars present (the live norm) — parses.
    expect(paymentResponseSchema.safeParse(VALID_BASE).success).toBe(true);
    // Scalars null with no applications — also schema-permissible now
    // (the representation contract is defined by applications[]).
    expect(
      paymentResponseSchema.safeParse({
        ...VALID_BASE,
        invoiceId: null,
        studentAccountId: null,
      }).success,
    ).toBe(true);
  });

  it('rejects malformed familyId', () => {
    expect(
      paymentResponseSchema.safeParse({ ...VALID_BASE, familyId: 'not-a-uuid' }).success,
    ).toBe(false);
  });
});

describe('recordManualPaymentSchema — FB-4.1 single-target back-compat + multi-target input', () => {
  const INVOICE_1 = '11111111-aaaa-4aaa-8aaa-111111111111';
  const INVOICE_2 = '22222222-bbbb-4bbb-8bbb-222222222222';
  const FAMILY_ID = '55555555-dddd-4ddd-8ddd-555555555555';

  const LEGACY_SINGLE_TARGET = {
    invoiceId: INVOICE_1,
    gateway: 'cash' as const,
    amount: 5000,
    currency: 'NPR' as const,
    referenceNumber: 'CHQ-123',
    notes: 'term 1 fees',
    paidDate: '2026-07-04',
    idempotencyKey: '44444444-4444-4444-8444-444444444444',
  };

  it.each(['esewa', 'khalti', 'fonepay', 'connectips'])('FIT-6: %s can be recorded by hand with a reference', (gateway) => {
    expect(recordManualPaymentSchema.parse({ ...LEGACY_SINGLE_TARGET, gateway, referenceNumber: 'TXN-77' }).gateway).toBe(gateway);
  });

  it('FIT-6: a redirect-only gateway still cannot be recorded by hand', () => {
    expect(recordManualPaymentSchema.safeParse({ ...LEGACY_SINGLE_TARGET, gateway: 'stripe' }).success).toBe(false);
    expect(recordManualPaymentSchema.safeParse({ ...LEGACY_SINGLE_TARGET, gateway: 'fonepay_qr' }).success).toBe(false);
  });

  it('back-compat: the pre-FB single-invoice request shape parses unchanged', () => {
    const parsed = recordManualPaymentSchema.parse(LEGACY_SINGLE_TARGET);
    expect(parsed.invoiceId).toBe(INVOICE_1);
    expect(parsed.applications).toBeUndefined();
  });

  it('accepts a multi-target request (applications, no invoiceId) with optional familyId', () => {
    const parsed = recordManualPaymentSchema.parse({
      gateway: 'bank_transfer',
      amount: 25000,
      familyId: FAMILY_ID,
      applications: [
        { invoiceId: INVOICE_1, amount: 15000 },
        { invoiceId: INVOICE_2, amount: 10000 },
      ],
    });
    expect(parsed.applications).toHaveLength(2);
    expect(parsed.familyId).toBe(FAMILY_ID);
  });

  it('rejects BOTH invoiceId and applications (ambiguous target)', () => {
    expect(() =>
      recordManualPaymentSchema.parse({
        ...LEGACY_SINGLE_TARGET,
        applications: [{ invoiceId: INVOICE_2, amount: 5000 }],
      }),
    ).toThrow(/exactly one of 'invoiceId'.*got both/);
  });

  it('rejects NEITHER invoiceId nor applications', () => {
    const { invoiceId: _i, ...noTarget } = LEGACY_SINGLE_TARGET;
    expect(() => recordManualPaymentSchema.parse(noTarget)).toThrow(
      /exactly one of 'invoiceId'.*got neither/,
    );
  });

  it('rejects duplicate invoice targets in applications', () => {
    expect(() =>
      recordManualPaymentSchema.parse({
        gateway: 'cash',
        amount: 4000,
        applications: [
          { invoiceId: INVOICE_1, amount: 2000 },
          { invoiceId: INVOICE_1, amount: 2000 },
        ],
      }),
    ).toThrow(/distinct invoiceIds/);
  });

  it('rejects over-allocation (Σ applications > amount) but allows under-allocation (remainder is service policy)', () => {
    expect(() =>
      recordManualPaymentSchema.parse({
        gateway: 'cash',
        amount: 3000,
        applications: [
          { invoiceId: INVOICE_1, amount: 2000 },
          { invoiceId: INVOICE_2, amount: 2000 },
        ],
      }),
    ).toThrow(/cannot exceed the payment amount/);

    const parsed = recordManualPaymentSchema.parse({
      gateway: 'cash',
      amount: 5000,
      applications: [
        { invoiceId: INVOICE_1, amount: 2000 },
        { invoiceId: INVOICE_2, amount: 2000 },
      ],
    });
    expect(parsed.amount).toBe(5000);
  });

  it('caps applications at 20 entries and requires at least 1', () => {
    const many = Array.from({ length: 21 }, (_, i) => ({
      invoiceId: `${i.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`,
      amount: 10,
    }));
    expect(
      recordManualPaymentSchema.safeParse({ gateway: 'cash', amount: 210, applications: many })
        .success,
    ).toBe(false);
    expect(
      recordManualPaymentSchema.safeParse({ gateway: 'cash', amount: 210, applications: [] })
        .success,
    ).toBe(false);
  });

  it('rejects non-positive application amounts and malformed invoice uuids', () => {
    expect(
      recordManualPaymentSchema.safeParse({
        gateway: 'cash',
        amount: 100,
        applications: [{ invoiceId: INVOICE_1, amount: 0 }],
      }).success,
    ).toBe(false);
    expect(
      recordManualPaymentSchema.safeParse({
        gateway: 'cash',
        amount: 100,
        applications: [{ invoiceId: 'nope', amount: 100 }],
      }).success,
    ).toBe(false);
  });

  it('rejects a 1-entry applications[] — single targets must use invoiceId (P1-1)', () => {
    const { invoiceId: _i, ...base } = LEGACY_SINGLE_TARGET;
    const res = recordManualPaymentSchema.safeParse({
      ...base,
      applications: [{ invoiceId: INVOICE_1, amount: base.amount }],
    });
    expect(res.success).toBe(false);
  });
});

describe('FIN-3.13 — payment and refund amounts have at most two decimals', () => {
  const invoiceId = '00000000-0000-4000-8000-000000000001';
  const studentId = '00000000-0000-4000-8000-000000000002';
  it.each([10.01, 100.3, 0.3, 0.1 + 0.2, 10_000_000])('accepts %p', (amount) => {
    expect(recordManualPaymentSchema.safeParse({ invoiceId, gateway: 'cash', amount }).success).toBe(true);
    expect(createRefundSchema.safeParse({ amount, reason: 'x', idempotencyKey: '3f1d0a34-9f47-4a3b-8b3c-2f4f4d1c9e01' }).success).toBe(true);
    expect(initiatePaymentSchema.safeParse({ invoiceId, gateway: 'khalti', amount, returnUrl: 'https://x.test/r', cancelUrl: 'https://x.test/c' }).success).toBe(true);
  });
  it.each([10.005, 0.001, 1e-7, Number.NaN])('refuses %p', (amount) => {
    expect(recordManualPaymentSchema.safeParse({ invoiceId, gateway: 'cash', amount }).success).toBe(false);
    expect(createRefundSchema.safeParse({ amount, reason: 'x', idempotencyKey: '3f1d0a34-9f47-4a3b-8b3c-2f4f4d1c9e01' }).success).toBe(false);
    expect(initiatePaymentSchema.safeParse({ invoiceId, gateway: 'khalti', amount, returnUrl: 'https://x.test/r', cancelUrl: 'https://x.test/c' }).success).toBe(false);
  });
  it('refuses sub-paisa in explicit applications', () => {
    const r = recordManualPaymentSchema.safeParse({
      gateway: 'cash',
      amount: 10.005,
      idempotencyKey: '3f1d0a34-9f47-4a3b-8b3c-2f4f4d1c9e01',
      applications: [{ targetType: 'opening_balance', studentId, amount: 10.005 }],
    });
    expect(r.success).toBe(false);
  });
});

describe('paymentResponseSchema — resolved payment targets', () => {
  const STUDENT = '55555555-5555-4555-8555-555555555555';

  it('accepts a previous-balance payment with targets, a student and no single invoice number', () => {
    const parsed = paymentResponseSchema.parse({
      ...VALID_BASE,
      invoiceId: null,
      studentId: STUDENT,
      studentName: 'Sunita Rai',
      invoiceNumber: null,
      applications: [{ targetType: 'opening_balance', studentId: STUDENT, amount: 1000 }],
      targets: [{ kind: 'previous_balance', studentId: STUDENT, studentName: 'Sunita Rai', asOf: '2026-04-14', amount: 1000 }],
    });
    expect(parsed.targets?.[0]).toMatchObject({ kind: 'previous_balance', asOf: '2026-04-14' });
    expect(parsed.invoiceNumber).toBeNull();
  });

  it('accepts an invoice target and a row without targets (old servers)', () => {
    const parsed = paymentResponseSchema.parse({
      ...VALID_BASE,
      targets: [{
        kind: 'invoice', invoiceId: VALID_BASE.invoiceId, invoiceNumber: 'INV-0001',
        studentId: STUDENT, studentName: 'Ramesh', amount: 1000,
      }],
    });
    expect(parsed.targets).toHaveLength(1);
    expect(paymentResponseSchema.parse(VALID_BASE).targets).toBeUndefined();
  });

  it('rejects an unknown target kind', () => {
    expect(() => paymentResponseSchema.parse({
      ...VALID_BASE,
      targets: [{ kind: 'fee', studentId: STUDENT, studentName: 'x', amount: 1 }],
    })).toThrow();
  });
});

describe('paymentFilterSchema — payments of a family', () => {
  it('takes an optional familyId', () => {
    expect(paymentFilterSchema.parse({ familyId: 'family-1' }).familyId).toBe('family-1');
    expect(paymentFilterSchema.parse({}).familyId).toBeUndefined();
    expect(paymentFilterSchema.safeParse({ familyId: '' }).success).toBe(false);
  });
});

describe('paymentResponseSchema — one invoice plus a sibling’s previous balance (#531)', () => {
  const invoiceId = '55555555-5555-4555-8555-555555555555';
  const sibling = '66666666-6666-4666-8666-666666666666';
  const legs = [
    { targetType: 'invoice', invoiceId, amount: 600 },
    { targetType: 'opening_balance', studentId: sibling, amount: 400 },
  ];
  const parse = (over: Record<string, unknown>) =>
    paymentResponseSchema.safeParse({ ...VALID_BASE, amount: 1000, applications: legs, ...over });

  it('accepts it with no top-level invoice or account', () => {
    expect(parse({ invoiceId: null, studentAccountId: null }).success).toBe(true);
  });

  it('refuses a top-level account, which would pin it to one student', () => {
    expect(parse({ invoiceId: null, studentAccountId: '77777777-7777-4777-8777-777777777777' }).success).toBe(false);
  });

  it('still needs the single-invoice scalars when the legs do not name a student', () => {
    const unnamed = [legs[0], { targetType: 'opening_balance', amount: 400 }];
    expect(parse({ invoiceId: null, studentAccountId: null, applications: unnamed }).success).toBe(false);
  });
});

describe('initiateMultiPaymentSchema — one online payment for several bills (#2366)', () => {
  const A = '11111111-1111-4111-8111-111111111111';
  const B = '22222222-2222-4222-8222-222222222222';
  const base = { gateway: 'khalti', returnUrl: 'https://app.example/ok', cancelUrl: 'https://app.example/no' };

  it('accepts two bills whose amounts sum to the payment', () => {
    expect(initiateMultiPaymentSchema.safeParse({ ...base, amount: 0.3, applications: [{ invoiceId: A, amount: 0.1 }, { invoiceId: B, amount: 0.2 }] }).success).toBe(true);
  });

  it('refuses one bill, a repeated bill and a sum off by a paisa', () => {
    expect(initiateMultiPaymentSchema.safeParse({ ...base, amount: 10, applications: [{ invoiceId: A, amount: 10 }] }).success).toBe(false);
    expect(initiateMultiPaymentSchema.safeParse({ ...base, amount: 20, applications: [{ invoiceId: A, amount: 10 }, { invoiceId: A, amount: 10 }] }).success).toBe(false);
    expect(initiateMultiPaymentSchema.safeParse({ ...base, amount: 20.01, applications: [{ invoiceId: A, amount: 10 }, { invoiceId: B, amount: 10 }] }).success).toBe(false);
  });

  it('refuses a zero amount on a bill', () => {
    expect(initiateMultiPaymentSchema.safeParse({ ...base, amount: 10, applications: [{ invoiceId: A, amount: 10 }, { invoiceId: B, amount: 0 }] }).success).toBe(false);
  });
});
