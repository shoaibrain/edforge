/**
 * `InvoicesService` — EPIC-FB FB-5.2 sibling discount evaluator (live
 * finding L5: the `sibling` rule condition existed with no evaluator).
 *
 * Pins:
 *   - rule matrix: percentage/fixed math, per-line maxDiscountAmount cap,
 *     clamp-to-line-subtotal, minSiblings gate, applicableFeeTypes gate
 *   - precedence: agreement > rule (agreement lines exempt; suppressed
 *     covered feeTypes never re-discounted); a rule ADDS to the operator
 *     discount, capped at the line (owner decision 2026-11-12, FIN-2.4)
 *   - determinism: highest priority wins, ties → lowest ruleId
 *   - tax math: discount participates in per-line after-discount tax
 *   - graceful degrade: count-resolver hard failure / rule-fetch failure →
 *     WARN + untouched lines + generation succeeds
 *   - zero rules → zero mutations and zero family lookups
 *   - the worker path (`generateForBulkWorker`) applies identically
 *   - the per-run memo: one rule fetch per run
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

const FS_TUITION = {
  feeStructureId: 'fs-1',
  name: 'Monthly Tuition',
  amount: 1000,
  feeType: 'tuition',
  frequency: 'monthly',
  gradeLevels: [],
  taxRate: 13,
  taxType: 'vat',
  version: 3,
};
const FS_TRANSPORT = {
  feeStructureId: 'fs-2',
  name: 'Transport Fee',
  amount: 500,
  feeType: 'transport',
  frequency: 'monthly',
  gradeLevels: [],
  taxRate: 0,
  taxType: undefined,
  version: 1,
};
const ALL_FS: Record<string, any> = { 'fs-1': FS_TUITION, 'fs-2': FS_TRANSPORT };

function siblingRule(overrides: Record<string, any> = {}) {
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
    feeStructureIds: ['fs-1', 'fs-2'],
    academicYear: '2082-83',
    billingPeriod: '2083-03',
    dueDate: '2026-08-15',
    issuedDate: '2026-07-10',
    ...overrides,
  } as any;
}

describe('InvoicesService — sibling discount evaluator (FB-5.2)', () => {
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
      }),
      getSchoolName: jest.fn().mockResolvedValue('Test School'),
      getAcademicYears: jest.fn().mockResolvedValue([{ yearId: 'ay-uuid', name: '2082-83' }]),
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

  // ────────────────────────────────────────────────────────────────────
  // Rule matrix
  // ────────────────────────────────────────────────────────────────────

  it('percentage rule on an applicable line: discount, reason sibling_discount:{ruleName}, discountRuleId, tax recomputed AFTER discount', async () => {
    siblingRules = [siblingRule()];

    await service.generate(SCHOOL_ID, makeDto(), ctx);

    const entity = putEntity();
    const tuition = lineByFs(entity, 'fs-1');
    // 1000 × 10% = 100 off; tax = round(900 × 13)/100 = 117 (discount-before-tax).
    expect(tuition.discount).toBe(100);
    expect(tuition.discountReason).toBe('sibling_discount:Sibling 10%');
    expect(tuition.discountRuleId).toBe('rule-1');
    expect(tuition.taxAmount).toBe(117);
    expect(tuition.total).toBe(1017);

    // Non-applicable feeType untouched.
    const transport = lineByFs(entity, 'fs-2');
    expect(transport.discount).toBe(0);
    expect(transport.discountRuleId).toBeUndefined();

    // Invoice totals reflect the rule discount.
    expect(entity.discountTotal).toBe(100);
    expect(entity.taxTotal).toBe(117);
    expect(entity.grandTotal).toBe(1017 + 500);
  });

  it('fixed rule applies its value PER LINE across every applicable feeType', async () => {
    siblingRules = [
      siblingRule({ type: 'fixed', value: 150, applicableFeeTypes: ['tuition', 'transport'] }),
    ];

    await service.generate(SCHOOL_ID, makeDto(), ctx);

    const entity = putEntity();
    expect(lineByFs(entity, 'fs-1').discount).toBe(150);
    expect(lineByFs(entity, 'fs-2').discount).toBe(150);
    expect(entity.discountTotal).toBe(300);
  });

  it('maxDiscountAmount caps PER LINE (each line capped independently, not a shared invoice budget)', async () => {
    siblingRules = [
      siblingRule({
        value: 50,
        applicableFeeTypes: ['tuition', 'transport'],
        maxDiscountAmount: 200,
      }),
    ];

    await service.generate(SCHOOL_ID, makeDto(), ctx);

    const entity = putEntity();
    // 50% of 1000 = 500 → capped 200; 50% of 500 = 250 → capped 200.
    expect(lineByFs(entity, 'fs-1').discount).toBe(200);
    expect(lineByFs(entity, 'fs-2').discount).toBe(200);
  });

  it('fixed rule larger than the line clamps to the line subtotal — total floors at 0, never negative', async () => {
    siblingRules = [siblingRule({ type: 'fixed', value: 800, applicableFeeTypes: ['transport'] })];

    await service.generate(SCHOOL_ID, makeDto(), ctx);

    const transport = lineByFs(putEntity(), 'fs-2');
    expect(transport.discount).toBe(500);
    expect(transport.total).toBe(0);
  });

  it('count below minSiblings → no rule applies (lines byte-identical to the no-rule shape)', async () => {
    siblingRules = [siblingRule({ condition: { type: 'sibling', minSiblings: 3 } })];
    siblingCountResolver.getActiveSiblingCount.mockResolvedValue(2);

    await service.generate(SCHOOL_ID, makeDto(), ctx);

    const tuition = lineByFs(putEntity(), 'fs-1');
    expect(tuition.discount).toBe(0);
    expect(tuition.discountRuleId).toBeUndefined();
    expect(tuition.discountReason).toBeUndefined();
  });

  // ────────────────────────────────────────────────────────────────────
  // Precedence
  // ────────────────────────────────────────────────────────────────────

  it('a rule ADDS to an operator manual discount (owner decision, FIN-2.4)', async () => {
    siblingRules = [siblingRule()];

    await service.generate(
      SCHOOL_ID,
      makeDto({ discounts: [{ feeStructureId: 'fs-1', amount: 300, reason: 'Principal waiver' }] }),
      ctx,
    );

    const tuition = lineByFs(putEntity(), 'fs-1');
    // Manual 300 + rule 10% (100).
    expect(tuition.discount).toBe(400);
    expect(tuition.discountReason).toBe('sibling_discount:Sibling 10%; Principal waiver');
    expect(tuition.discountRuleId).toBe('rule-1');
  });

  it('manual + rule never exceed the line subtotal', async () => {
    siblingRules = [siblingRule()];

    await service.generate(
      SCHOOL_ID,
      makeDto({ discounts: [{ feeStructureId: 'fs-1', amount: 950, reason: 'Principal waiver' }] }),
      ctx,
    );

    const tuition = lineByFs(putEntity(), 'fs-1');
    // 950 + 100 = 1,050 on a 1,000 line → capped at 1,000.
    expect(tuition.discount).toBe(1000);
    expect(tuition.total).toBe(0);
  });

  it('a manual discount on a NON-matching line survives untouched', async () => {
    siblingRules = [siblingRule()]; // tuition only

    await service.generate(
      SCHOOL_ID,
      makeDto({ discounts: [{ feeStructureId: 'fs-2', amount: 50, reason: 'Bus pass' }] }),
      ctx,
    );

    const transport = lineByFs(putEntity(), 'fs-2');
    expect(transport.discount).toBe(50);
    expect(transport.discountReason).toBe('Bus pass');
    expect(transport.discountRuleId).toBeUndefined();
  });

  it('agreement precedence: covered feeType is suppressed BEFORE rules run; agreement line stays undiscounted; uncovered line still gets the rule', async () => {
    siblingRules = [siblingRule({ applicableFeeTypes: ['tuition', 'transport'] })];
    agreementResolver.getActiveAgreementForStudent.mockResolvedValue({
      agreement: {
        agreementId: 'agr-1',
        schoolId: SCHOOL_ID,
        title: 'Sharma Family 2083',
        studentIds: [STUDENT_ID],
        agreementType: 'fixed_total',
        coveredFeeTypes: ['tuition'],
        terms: {
          agreementType: 'fixed_total',
          totalAmount: 12000,
          allocation: [{ studentId: STUDENT_ID, amount: 12000 }],
        },
        status: 'active',
        effectiveFrom: '2026-04-14',
        effectiveTo: '2027-04-13',
        isActive: true,
        version: 2,
      },
      allocationForStudent: 12000,
    });

    // An agreement may not replace a taxed fee (AG-D11), so tuition is untaxed here.
    ALL_FS['fs-1'] = { ...FS_TUITION, taxRate: 0, taxType: undefined };
    try {
      await service.generate(SCHOOL_ID, makeDto(), ctx);
    } finally {
      ALL_FS['fs-1'] = FS_TUITION;
    }

    const entity = putEntity();
    // No standard tuition line exists (suppressed).
    expect(entity.lineItems.some((li) => li.feeStructureId === 'fs-1')).toBe(false);
    // Agreement replacement line: never touched by the rule.
    const agreementLine = entity.lineItems.find((li) => li.agreementId === 'agr-1')!;
    expect(agreementLine.discount).toBe(0);
    expect(agreementLine.discountRuleId).toBeUndefined();
    // Uncovered transport still receives the rule discount (10% of 500).
    const transport = lineByFs(entity, 'fs-2');
    expect(transport.discount).toBe(50);
    expect(transport.discountRuleId).toBe('rule-1');
  });

  it("custom lines never match — even a rule targeting feeType 'custom'", async () => {
    siblingRules = [siblingRule({ applicableFeeTypes: ['custom'] })];

    await service.generate(
      SCHOOL_ID,
      makeDto({ customLineItems: [{ name: 'Annual picnic', amount: 250, feeType: 'miscellaneous' }] }),
      ctx,
    );

    const entity = putEntity();
    const custom = entity.lineItems.find((li) => li.isCustom)!;
    expect(custom.discount).toBe(0);
    expect(custom.discountRuleId).toBeUndefined();
  });

  // ────────────────────────────────────────────────────────────────────
  // Determinism across multiple matching rules
  // ────────────────────────────────────────────────────────────────────

  it('two matching rules: HIGHEST priority value wins', async () => {
    siblingRules = [
      siblingRule({ discountRuleId: 'rule-low', name: 'Low', value: 5, priority: 1 }),
      siblingRule({ discountRuleId: 'rule-high', name: 'High', value: 20, priority: 9 }),
    ];

    await service.generate(SCHOOL_ID, makeDto(), ctx);

    const tuition = lineByFs(putEntity(), 'fs-1');
    expect(tuition.discountRuleId).toBe('rule-high');
    expect(tuition.discount).toBe(200);
  });

  it('priority tie → lowest ruleId wins (pinned determinism)', async () => {
    siblingRules = [
      siblingRule({ discountRuleId: 'rule-bbb', name: 'B', value: 20, priority: 5 }),
      siblingRule({ discountRuleId: 'rule-aaa', name: 'A', value: 5, priority: 5 }),
    ];

    await service.generate(SCHOOL_ID, makeDto(), ctx);

    const tuition = lineByFs(putEntity(), 'fs-1');
    expect(tuition.discountRuleId).toBe('rule-aaa');
    expect(tuition.discount).toBe(50);
  });

  // ────────────────────────────────────────────────────────────────────
  // Zero-rules + degrade paths
  // ────────────────────────────────────────────────────────────────────

  it('zero sibling rules → zero family lookups and untouched lines (golden contract)', async () => {
    siblingRules = [];

    await service.generate(
      SCHOOL_ID,
      makeDto({ discounts: [{ feeStructureId: 'fs-1', amount: 100, reason: 'Sibling discount' }] }),
      ctx,
    );

    expect(siblingCountResolver.getActiveSiblingCount).not.toHaveBeenCalled();
    const tuition = lineByFs(putEntity(), 'fs-1');
    expect(tuition.discount).toBe(100);
    expect(tuition.discountReason).toBe('Sibling discount');
    expect(tuition.discountRuleId).toBeUndefined();
  });

  it('#1878: a scholarship rule naming the student applies, with no family lookup', async () => {
    siblingRules = [siblingRule({ name: 'Merit scholarship', type: 'percentage', value: 100, condition: { type: 'scholarship', studentIds: [STUDENT_ID] } })];

    await service.generate(SCHOOL_ID, makeDto(), ctx);

    const tuition = lineByFs(putEntity(), 'fs-1');
    expect(tuition.discount).toBe(1000);
    expect(tuition.discountReason).toBe('scholarship_discount:Merit scholarship');
    expect(tuition.total).toBe(0);
    expect(siblingCountResolver.getActiveSiblingCount).not.toHaveBeenCalled();
  });

  it('#1878: a scholarship rule naming other students does not apply', async () => {
    siblingRules = [siblingRule({ value: 100, condition: { type: 'scholarship', studentIds: ['someone-else'] } })];
    await service.generate(SCHOOL_ID, makeDto(), ctx);
    expect(lineByFs(putEntity(), 'fs-1').discount).toBe(0);
  });

  it('#1878: scholarship and sibling both match: the higher priority wins, never both stacked', async () => {
    siblingRules = [
      siblingRule({ discountRuleId: 'sib', value: 10, priority: 1 }),
      siblingRule({ discountRuleId: 'sch', name: 'Staff child', value: 50, priority: 5, condition: { type: 'staff_child', studentIds: [STUDENT_ID] } }),
    ];
    siblingCountResolver.getActiveSiblingCount.mockResolvedValue(3);

    await service.generate(SCHOOL_ID, makeDto(), ctx);

    const tuition = lineByFs(putEntity(), 'fs-1');
    expect(tuition.discount).toBe(500);
    expect(tuition.discountRuleId).toBe('sch');
  });

  it('non-sibling active rules are ignored by the evaluator', async () => {
    siblingRules = []; // sibling filter runs inside the fetch; simulate at query level:
    dynamoDBClient.queryGSI.mockImplementation(async (...args: unknown[]) =>
      args[3] === 'DISCOUNT_RULE'
        ? {
            items: [
              siblingRule({ condition: { type: 'early_payment', daysBefore: 10 } }),
              siblingRule({ condition: { type: 'staff_child' }, discountRuleId: 'rule-2' }),
            ],
            hasMore: false,
          }
        : { items: [], hasMore: false },
    );

    await service.generate(SCHOOL_ID, makeDto(), ctx);

    expect(siblingCountResolver.getActiveSiblingCount).not.toHaveBeenCalled();
    expect(lineByFs(putEntity(), 'fs-1').discount).toBe(0);
  });

  it('count resolver HARD-THROWS → WARN, no discount, generation succeeds (family outage never 5xxes)', async () => {
    siblingRules = [siblingRule()];
    siblingCountResolver.getActiveSiblingCount.mockRejectedValue(new Error('academics exploded'));

    const dto = await service.generate(SCHOOL_ID, makeDto(), ctx);

    expect(dto.invoiceNumber).toBe('INV-2026-0001');
    const tuition = lineByFs(putEntity(), 'fs-1');
    expect(tuition.discount).toBe(0);
    expect(tuition.discountRuleId).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('academics exploded'));
  });

  it('rule-list fetch failure → WARN, no discount, generation succeeds', async () => {
    dynamoDBClient.queryGSI.mockImplementation(async (...args: unknown[]) => {
      if (args[3] === 'DISCOUNT_RULE') throw new Error('DDB throttled');
      return { items: [], hasMore: false };
    });

    const dto = await service.generate(SCHOOL_ID, makeDto(), ctx);

    expect(dto.invoiceNumber).toBe('INV-2026-0001');
    expect(lineByFs(putEntity(), 'fs-1').discount).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('DDB throttled'));
  });

  it('count of 0 (no family / flag off in academics) → no discount', async () => {
    siblingRules = [siblingRule()];
    siblingCountResolver.getActiveSiblingCount.mockResolvedValue(0);

    await service.generate(SCHOOL_ID, makeDto(), ctx);

    expect(lineByFs(putEntity(), 'fs-1').discount).toBe(0);
  });

  // ────────────────────────────────────────────────────────────────────
  // BH-1.4 — academic-year scoping (label→id via identity)
  // ────────────────────────────────────────────────────────────────────

  it('BH-1.4 — rule for the MATCHING academic year applies (label 2082-83 → ay-uuid)', async () => {
    siblingRules = [siblingRule({ academicYearId: 'ay-uuid' })];

    await service.generate(SCHOOL_ID, makeDto(), ctx);

    expect(identityClient.getAcademicYears).toHaveBeenCalledWith(SCHOOL_ID, ctx);
    expect(lineByFs(putEntity(), 'fs-1').discount).toBe(100);
  });

  it('BH-1.4 — webhook style: academicYear is a UUID matching y.yearId → rule scoped correctly (field-name join)', async () => {
    // The enrollment webhook passes `academicYear = params.academicYearId`
    // (a UUID), NOT the operator-facing label. resolveAcademicYearId must
    // match on EITHER yearId or name so the webhook path scopes rules instead
    // of degrading to a permanent no-op.
    siblingRules = [siblingRule({ academicYearId: 'ay-uuid' })];

    await service.generate(SCHOOL_ID, makeDto({ academicYear: 'ay-uuid' }), ctx);

    expect(identityClient.getAcademicYears).toHaveBeenCalledWith(SCHOOL_ID, ctx);
    expect(lineByFs(putEntity(), 'fs-1').discount).toBe(100);
  });

  it('BH-1.4 service-auth — an Accountant-role generation RESOLVES the year and EXCLUDES a different-year rule (no role dependency after the internal-key retarget)', async () => {
    // The pre-fix bug: identity's operator AY route is
    // @RequirePermission('scheduling','view'); the Accountant (billing role, no
    // scheduling:view) and the enrollment-webhook context 403'd → getAcademicYears
    // returned null → resolver 'unavailable' → UNSCOPED (a DIFFERENT-year rule
    // would then wrongly apply). With the internal service-auth route,
    // getAcademicYears succeeds regardless of role, so an Accountant-scoped
    // generation truly RESOLVES the label→id. Proof it's a definitive resolution
    // and not an unscoped fallback: a rule pinned to a DIFFERENT year is EXCLUDED.
    const accountantCtx = { ...ctx, role: 'Accountant' };
    siblingRules = [siblingRule({ academicYearId: 'ay-DIFFERENT' })];

    await service.generate(SCHOOL_ID, makeDto(), accountantCtx);

    expect(identityClient.getAcademicYears).toHaveBeenCalledWith(SCHOOL_ID, accountantCtx);
    // Different-year rule excluded → discount 0. Under the old unscoped degrade
    // this would have been 100 (the money bug). Resolved, not degraded.
    expect(siblingCountResolver.getActiveSiblingCount).not.toHaveBeenCalled();
    expect(lineByFs(putEntity(), 'fs-1').discount).toBe(0);
  });

  it('BH-1.4 — rule for a DIFFERENT academic year is now EXCLUDED (was a leak pre-fix)', async () => {
    // Rule pins a different AY than the invoice's resolved year → filtered out.
    siblingRules = [siblingRule({ academicYearId: 'ay-DIFFERENT' })];

    await service.generate(SCHOOL_ID, makeDto(), ctx);

    expect(siblingCountResolver.getActiveSiblingCount).not.toHaveBeenCalled();
    expect(lineByFs(putEntity(), 'fs-1').discount).toBe(0);
  });

  it('BH-1.4 — identity UNAVAILABLE (getAcademicYears returns null) → degrade to UNSCOPED (rule still applies, WARN)', async () => {
    // getAcademicYears returns null (call FAILED / identity down) → resolver
    // yields { kind: 'unavailable' } → unscoped degrade: every active sibling
    // rule applies regardless of its AY (the safe outage behavior, distinct
    // from a definitive no-match).
    identityClient.getAcademicYears.mockResolvedValue(null);
    siblingRules = [siblingRule({ academicYearId: 'ay-SOME-OTHER-YEAR' })];

    await service.generate(SCHOOL_ID, makeDto(), ctx);

    expect(lineByFs(putEntity(), 'fs-1').discount).toBe(100);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('identity unavailable'),
    );
  });

  it('BH-1.4 — UNAVAILABLE is NOT memoized: two generations both call getAcademicYears (transient blip retried within a run)', async () => {
    // A null (unavailable) outcome must NOT poison the per-run memo, so a
    // later invoice in the same bulk run retries identity rather than
    // inheriting the outage. This is the money fix for "one identity blip
    // disables AY scoping for the rest of the run".
    identityClient.getAcademicYears.mockResolvedValue(null);
    siblingRules = [siblingRule({ academicYearId: 'ay-uuid' })];
    const memo = createSiblingDiscountMemo();

    // The period guard reads the years through identity's own cache; only the sibling path counts here.
    jest.spyOn(service as any, 'periodRangeResolver').mockResolvedValue(undefined);
    await service.generate(SCHOOL_ID, makeDto(), ctx, undefined, memo);
    await service.generate(SCHOOL_ID, makeDto({ studentId: 'student-2-uuid' }), ctx, undefined, memo);

    // Both generations re-called identity — the unavailable outcome was not memoized.
    expect(identityClient.getAcademicYears).toHaveBeenCalledTimes(2);
    // The memo map holds no entry for this label (only definitive outcomes are memoized).
    expect(memo.academicYearIds.size).toBe(0);
  });

  it('BH-1.4 — label NOT FOUND among the school years (identity responded, no match) → year-pinned rule NOT applied (NO discount) [money fix]', async () => {
    // The money-correctness pivot: identity RESPONDED with a year list and NO
    // year matches the generation label. A year-pinned sibling rule (all
    // sibling rules are year-pinned) must NOT fire — a definitively-unknown
    // year must not trigger a year-pinned discount (previously this wrongly
    // degraded to unscoped and reopened BH-1.4's stale-year money bug).
    identityClient.getAcademicYears.mockResolvedValue([
      { yearId: 'ay-2083-84', name: '2083-84' },
    ]);
    siblingRules = [siblingRule({ academicYearId: 'ay-anything' })];

    await service.generate(SCHOOL_ID, makeDto(), ctx);

    const tuition = lineByFs(putEntity(), 'fs-1');
    expect(tuition.discount).toBe(0);
    expect(tuition.discountRuleId).toBeUndefined();
    expect(tuition.discountReason).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('not found'),
    );
  });

  it('BH-1.4 — AY resolved once per run (memo): two generations, ONE getAcademicYears call', async () => {
    siblingRules = [siblingRule({ academicYearId: 'ay-uuid' })];
    const memo = createSiblingDiscountMemo();

    // The period guard reads the years through identity's own cache; only the sibling path counts here.
    jest.spyOn(service as any, 'periodRangeResolver').mockResolvedValue(undefined);
    await service.generate(SCHOOL_ID, makeDto(), ctx, undefined, memo);
    await service.generate(SCHOOL_ID, makeDto({ studentId: 'student-2-uuid' }), ctx, undefined, memo);

    expect(identityClient.getAcademicYears).toHaveBeenCalledTimes(1);
  });

  // ────────────────────────────────────────────────────────────────────
  // Memo + worker path
  // ────────────────────────────────────────────────────────────────────

  it('one memo across a run → rule list fetched ONCE (per-job economy)', async () => {
    siblingRules = [siblingRule()];
    const memo = createSiblingDiscountMemo();

    await service.generate(SCHOOL_ID, makeDto(), ctx, undefined, memo);
    await service.generate(SCHOOL_ID, makeDto({ studentId: 'student-2-uuid' }), ctx, undefined, memo);

    const ruleFetches = dynamoDBClient.queryGSI.mock.calls.filter(
      (c: unknown[]) => c[3] === 'DISCOUNT_RULE',
    );
    expect(ruleFetches).toHaveLength(1);
  });

  it('generateForBulkWorker applies the same evaluator (worker/bulk path parity)', async () => {
    siblingRules = [siblingRule()];

    await service.generateForBulkWorker(
      SCHOOL_ID,
      makeDto({
        preAllocatedInvoiceNumber: 'INV-2026-0042',
        cachedSchoolName: 'Test School',
        cachedCurrency: 'NPR',
      }),
      ctx,
      undefined,
      createSiblingDiscountMemo(),
    );

    const entity = putEntity();
    const tuition = lineByFs(entity, 'fs-1');
    expect(tuition.discount).toBe(100);
    expect(tuition.discountReason).toBe('sibling_discount:Sibling 10%');
    expect(tuition.discountRuleId).toBe('rule-1');
    expect(entity.status).toBe('draft');
  });
});

// Finance switches refuse when the flag store has never been read; these specs run on an empty, known store.
const savedFinanceFlags = process.env.CORE_FLAGS_JSON;
beforeAll(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); });
afterAll(() => { if (savedFinanceFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedFinanceFlags; });
