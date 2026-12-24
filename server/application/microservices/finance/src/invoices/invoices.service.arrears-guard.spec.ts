/**
 * An invoice may not bill a receivable.
 *
 * The pilot principal asked how to "generate an invoice adding arrears and the
 * bill of Kartik month". An invoice line credits REVENUE and debits
 * receivables; arrears already sit in receivables from the invoice that raised
 * them. Billing them again credits revenue a second time for one economic
 * event — it overstates the period's income, not merely the amount owed. The
 * invoice states the balance brought forward; its lines only charge.
 *
 * Nothing enforced that. Ad-hoc ("custom") lines were free text plus an
 * arbitrary amount, stamped `feeType: 'custom'`, with a FRESHLY RANDOM
 * synthetic `feeStructureId` — so the duplicate guard, which compares
 * `feeStructureId`s, could never recognise that the same ad-hoc charge had
 * already been billed. That broke duplicate detection for every legitimate
 * one-off charge too, not just arrears.
 *
 * Three layers, pinned here:
 *
 *   1. STRUCTURAL — an ad-hoc line must declare a revenue type from
 *      `adHocFeeTypeEnum`. There is no receivable member, so the illegitimate
 *      line is inexpressible in the contract rather than merely discouraged.
 *   2. IDENTITY — the synthetic id is derived from (feeType, name), so
 *      identical charges collide and the duplicate guard can compare them.
 *   3. HEURISTIC — descriptions naming a previous balance are refused with
 *      `ARREARS_NOT_BILLABLE`, pointing at the printed balance. This layer is
 *      bypassable by design limits (see the final case); it teaches at the
 *      moment of the mistake. Prevention is layers 1 and 2.
 */

import { Logger } from '@nestjs/common';
import {
  InvoicesService,
  assertNoReceivableLines,
  adHocLineId,
} from './invoices.service';
import { customLineItemSchema, adHocFeeTypeEnum } from '@aibrains/shared-types';

const TENANT_ID = 'tenant-uuid';
const SCHOOL_ID = 'school-uuid';
const STUDENT_ID = '11111111-1111-4111-8111-111111111111';

const ctx = {
  tenantId: TENANT_ID,
  userId: 'user-1',
  jwtToken: 'jwt',
  role: 'TenantAdmin',
  schoolId: SCHOOL_ID,
} as any;

function makeFeeStructure(id = 'fs-1') {
  return {
    feeStructureId: id,
    name: 'Monthly Tuition',
    amount: 1000,
    quantity: 1,
    feeType: 'tuition',
    frequency: 'monthly',
    gradeLevels: [],
    taxRate: 0,
    taxType: 'none',
    version: 1,
  };
}

function buildService(overrides: Record<string, any> = {}) {
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(null),
    putItem: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    transactWrite: jest.fn(async function (this: any, client: unknown, items: any[]) {
      // The invoice is written in one transaction with its number claim; the
      // assertions read it back from putItem.
      for (const it of items ?? []) if (it?.Put?.Item?.entityType === 'INVOICE') await this.putItem(client, it.Put.Item);
    }),
    getTableName: jest.fn().mockReturnValue('edforge-finance-basic'),
  };
  const identityClient = {
    getStudentInfo: jest.fn().mockResolvedValue({
      studentId: STUDENT_ID,
      firstName: 'Aakriti',
      lastName: 'Sharma',
      gradeLevel: '4',
    }),
    getSchoolName: jest.fn().mockResolvedValue('Test School'),
    getStudentIdsByGrade: jest.fn().mockResolvedValue([STUDENT_ID]),
    getStudentGradesBySchool: jest.fn().mockResolvedValue(new Map()),
  };
  const feeStructuresService = {
    getFeeFamilies: jest.fn().mockResolvedValue(new Map()),
    getByIds: jest.fn().mockResolvedValue([makeFeeStructure()]),
  };
  const studentAccountsService = {
    getOrCreate: jest.fn().mockResolvedValue({
      accountId: 'account-uuid',
      studentId: STUDENT_ID,
    }),
    list: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const sequenceService = {
    nextInvoiceNumber: jest.fn().mockResolvedValue('INV-2026-0001'),
  };
  const tenantSettings = { getCurrency: jest.fn().mockResolvedValue('NPR') };
  const eventsService = {
    publishInvoiceGenerated: jest.fn().mockResolvedValue(undefined),
    publishInvoiceIssued: jest.fn().mockResolvedValue(undefined),
  };

  const c = {
    dynamoDBClient,
    identityClient,
    feeStructuresService,
    studentAccountsService,
    sequenceService,
    tenantSettings,
    eventsService,
    ...overrides,
  };

  const service = new InvoicesService(
    c.dynamoDBClient as any,
    c.eventsService as any,
    c.identityClient as any,
    c.tenantSettings as any,
    c.sequenceService as any,
    c.feeStructuresService as any,
    c.studentAccountsService as any,
    { optimize: jest.fn(async (u: unknown) => u) } as any,
  );

  return { service, ...c };
}


function dto(overrides: Record<string, any> = {}) {
  return {
    studentId: STUDENT_ID,
    academicYear: '2026-2027',
    billingPeriod: 'Kartik',
    feeStructureIds: ['fs-1'],
    dueDate: '2026-11-25',
    ...overrides,
  } as any;
}

// ============================================================================
// Layer 1 — the contract
// ============================================================================

describe('ad-hoc line contract', () => {
  it('requires a declared revenue type', () => {
    const res = customLineItemSchema.safeParse({
      name: 'Lost library book',
      amount: 500,
    });
    expect(res.success).toBe(false);
  });

  it("rejects 'custom' — the value that classified nothing", () => {
    const res = customLineItemSchema.safeParse({
      name: 'Lost library book',
      amount: 500,
      feeType: 'custom',
    });
    expect(res.success).toBe(false);
  });

  it('accepts a real revenue type', () => {
    const res = customLineItemSchema.safeParse({
      name: 'Lost library book',
      amount: 500,
      feeType: 'library',
    });
    expect(res.success).toBe(true);
  });

  /**
   * The structural guarantee. If a receivable-shaped member is ever added to
   * this enum, the whole defence collapses — an operator could declare it and
   * every other layer would wave the line through. Fail loudly here instead.
   */
  it('offers no receivable-shaped revenue type to declare', () => {
    const forbidden = /arrear|due|balance|outstanding|carry|forward|receivable/i;
    const offending = adHocFeeTypeEnum.options.filter((o) => forbidden.test(o));
    expect(offending).toEqual([]);
  });
});

// ============================================================================
// Layer 2 — derived identity
// ============================================================================

describe('adHocLineId', () => {
  it('is stable for the same charge', () => {
    expect(adHocLineId('library', 'Lost library book')).toBe(
      adHocLineId('library', 'Lost library book'),
    );
  });

  it('ignores case and surrounding whitespace', () => {
    expect(adHocLineId('library', '  Lost   Library Book ')).toBe(
      adHocLineId('library', 'lost library book'),
    );
  });

  it('separates different charges, and the same name under a different type', () => {
    expect(adHocLineId('library', 'Lost library book')).not.toBe(
      adHocLineId('library', 'Annual picnic'),
    );
    expect(adHocLineId('library', 'Replacement')).not.toBe(
      adHocLineId('uniform', 'Replacement'),
    );
  });

  it('is a valid uuid, so it still satisfies the line-item schema', () => {
    expect(adHocLineId('library', 'Lost library book')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});

// ============================================================================
// Layer 3 — the wording refusal
// ============================================================================

describe('assertNoReceivableLines', () => {
  it.each([
    ['Arrears'],
    ['arrear'],
    ['Previous dues'],
    ['previous balance'],
    ['Previous month invoice'],
    ['Past due amount'],
    ['Carry forward'],
    ['carried-forward amount'],
    ['Brought forward'],
    ['Balance b/f'],
    ['Old dues'],
    ['Outstanding dues'],
    ['outstanding balance'],
    ['Opening balance'],
    ['Unpaid dues'],
    ['बक्यौता'],
    ['पुरानो बाँकी'],
    ['अघिल्लो महिना'],
  ])('refuses %s', (name) => {
    expect(() => assertNoReceivableLines([{ name }])).toThrow(
      /looks like a previous balance/,
    );
  });

  it('names the statement as the correct document, not just "no"', () => {
    try {
      assertNoReceivableLines([{ name: 'Previous dues' }]);
      throw new Error('expected a refusal');
    } catch (err: any) {
      // Finance's convention: the domain code travels as `code`; the global
      // filter keeps `errorCode` for the HTTP class (BAD_REQUEST). Setting
      // `errorCode` here would overwrite that class on the wire.
      expect(err.response?.code).toBe('ARREARS_NOT_BILLABLE');
      expect(err.response).not.toHaveProperty('errorCode');
      expect(err.response?.message ?? err.message).toMatch(/balance brought forward/i);
    }
  });

  it.each([
    ['Lost library book'],
    ['Annual picnic'],
    ['Uniform set — size M'],
    ['Exam re-sit fee'],
    ['Transport — extra route'],
    ['Stationery kit'],
    ['Hostel laundry'],
  ])('allows the legitimate one-off %s', (name) => {
    expect(() => assertNoReceivableLines([{ name }])).not.toThrow();
  });

  it('tolerates absent and empty input', () => {
    expect(() => assertNoReceivableLines(undefined)).not.toThrow();
    expect(() => assertNoReceivableLines([])).not.toThrow();
  });

  /**
   * Honest about the limit. A determined operator can defeat a wording check
   * ("P. dues"), which is exactly why it is the OUTERMOST layer and not the
   * defence. What such a line can never do is declare itself a receivable —
   * `adHocFeeTypeEnum` has no such member — so it lands in the books as
   * whatever revenue type was chosen, where it is visible and auditable
   * rather than silently correct.
   */
  it('does not claim to catch a deliberately obfuscated description', () => {
    expect(() => assertNoReceivableLines([{ name: 'P. dues' }])).not.toThrow();
  });
});

// ============================================================================
// Wired into both ways of raising an invoice
// ============================================================================

describe('InvoicesService — arrears cannot reach an invoice', () => {
  let warnSpy: jest.SpyInstance;
  beforeEach(() => {
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });
  afterEach(() => warnSpy.mockRestore());

  it('refuses on the single path before doing any work', async () => {
    const { service, feeStructuresService, dynamoDBClient } = buildService();

    await expect(
      service.generate(
        SCHOOL_ID,
        dto({
          customLineItems: [
            { name: 'Previous dues', amount: 22550, feeType: 'miscellaneous' },
          ],
        }),
        ctx,
      ),
    ).rejects.toMatchObject({ status: 400 });

    // Rejected at the boundary — no fee-structure read, no write.
    expect(feeStructuresService.getByIds).not.toHaveBeenCalled();
    expect(dynamoDBClient.putItem).not.toHaveBeenCalled();
  });

  it('refuses on the bulk path, once, before resolving students', () => {
    const { service } = buildService();

    expect(() =>
      service.assertAdHocLinesBillable([{ name: 'Arrears carried forward' }]),
    ).toThrow(/looks like a previous balance/);
  });

  it('still raises a legitimate invoice carrying a one-off charge', async () => {
    const { service, dynamoDBClient } = buildService();

    await service.generate(
      SCHOOL_ID,
      dto({
        customLineItems: [
          { name: 'Lost library book', amount: 500, feeType: 'library' },
        ],
      }),
      ctx,
    );

    const entity = dynamoDBClient.putItem.mock.calls.at(-1)![1] as any;
    const adHoc = entity.lineItems.find((li: any) => li.isCustom);
    expect(adHoc.feeType).toBe('library');
    expect(adHoc.feeStructureId).toBe(adHocLineId('library', 'Lost library book'));
    expect(entity.grandTotal).toBe(1500);
  });

  /**
   * Persisting the type is not enough — it must come back out. This case
   * asserted only the stored entity, which is how a write-only `feeType`
   * passed review and was caught in deploy validation instead.
   */
  it('returns the declared revenue type in the response, not just in storage', async () => {
    const { service } = buildService();

    const invoice = await service.generate(
      SCHOOL_ID,
      dto({ customLineItems: [{ name: 'Lost library book', amount: 500, feeType: 'library' }] }),
      ctx,
    );

    const adHoc = invoice.lineItems.find((li) => li.isCustom)!;
    expect(adHoc.feeType).toBe('library');
    expect(invoice.lineItems.find((li) => !li.isCustom)!.feeType).toBe('tuition');
  });
});

// ============================================================================
// The duplicate hole the random id left open
// ============================================================================

describe('InvoicesService — the same one-off charge twice in one period', () => {
  let warnSpy: jest.SpyInstance;
  beforeEach(() => {
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });
  afterEach(() => warnSpy.mockRestore());

  function existingInvoice(lineFeeIds: string[]) {
    return {
      invoiceId: 'inv-existing',
      status: 'issued',
      billingPeriod: 'Kartik',
      lineItems: lineFeeIds.map((id) => ({ feeStructureId: id })),
    };
  }

  it('is refused — the derived id makes it recognisable', async () => {
    const { service, dynamoDBClient } = buildService();
    // Kartik already carries this exact ad-hoc charge, against a DIFFERENT
    // fee structure, so the catalogued-fee rule alone would not fire.
    dynamoDBClient.queryGSI.mockResolvedValue({
      items: [existingInvoice(['fs-99', adHocLineId('library', 'Lost library book')])],
      hasMore: false,
    });

    await expect(
      service.generate(
        SCHOOL_ID,
        dto({
          customLineItems: [
            { name: 'Lost library book', amount: 500, feeType: 'library' },
          ],
        }),
        ctx,
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('still allows a DIFFERENT one-off charge in the same period', async () => {
    const { service, dynamoDBClient } = buildService();
    dynamoDBClient.queryGSI.mockResolvedValue({
      items: [existingInvoice(['fs-99', adHocLineId('library', 'Lost library book')])],
      hasMore: false,
    });

    await expect(
      service.generate(
        SCHOOL_ID,
        dto({
          feeStructureIds: ['fs-1'],
          customLineItems: [
            { name: 'Annual picnic', amount: 250, feeType: 'miscellaneous' },
          ],
        }),
        ctx,
      ),
    ).resolves.toBeDefined();
  });

  /**
   * Regression pin for the OR semantics. Folding the ad-hoc ids into the
   * catalogued `every(...)` check would LOOSEN the guard: adding any new
   * ad-hoc line would make `every` fail, letting a second invoice re-bill the
   * tuition alongside it.
   */
  it('keeps refusing a re-billed catalogued fee even when an ad-hoc line is added', async () => {
    const { service, dynamoDBClient } = buildService();
    dynamoDBClient.queryGSI.mockResolvedValue({
      items: [existingInvoice(['fs-1'])],
      hasMore: false,
    });

    await expect(
      service.generate(
        SCHOOL_ID,
        dto({
          feeStructureIds: ['fs-1'],
          customLineItems: [
            { name: 'Annual picnic', amount: 250, feeType: 'miscellaneous' },
          ],
        }),
        ctx,
      ),
    ).rejects.toMatchObject({ status: 409 });
  });
});

// Finance switches refuse when the flag store has never been read; these specs run on an empty, known store.
const savedFinanceFlags = process.env.CORE_FLAGS_JSON;
beforeAll(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); });
afterAll(() => { if (savedFinanceFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedFinanceFlags; });
