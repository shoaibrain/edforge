/**
 * `InvoicesService.generate` — GOLDEN no-agreement output (EPIC-FB FB-3.3).
 *
 * **Backward-compat contract (epic §3.3 step 2):** when no billing agreement
 * exists for the student — resolver returns null — OR the feature flag is
 * off, the standard generation path must stay BYTE-IDENTICAL to the
 * pre-agreement behavior. This spec was written and run green against the
 * UNMODIFIED service BEFORE the FB-3.3 agreement hook landed, pinning the
 * exact produced entity + response DTO as literal expected objects (NOT
 * toMatchSnapshot — a snapshot would silently re-pin on `-u`).
 *
 * Fixture is deliberately representative: two fee structures (one taxed +
 * discounted, one plain), an operator custom line item, and both autoIssue
 * variants. Determinism: uuid v4 is mocked to a counter sequence and the
 * clock is pinned via fake timers.
 *
 * Three run modes, all of which must produce the SAME pinned output:
 *   1. pre-FB-3.3 service (no resolver wired — proves the pin is honest)
 *   2. post-FB-3.3, resolver wired and returning null
 *   3. post-FB-3.3, BILLING_AGREEMENTS_ENABLED='false' (FB-3.9 iii)
 */

jest.mock('uuid', () => {
  let n = 0;
  return {
    v4: jest.fn(() => `uuid-${++n}`),
    // v5 is DETERMINISTIC by design — ad-hoc line ids are derived from
    // (feeType, name) so identical charges collide and the duplicate guard
    // can see them. Keep that property in the mock, or the golden output
    // stops exercising it.
    v5: jest.fn((name: string) => `v5-${name}`),
    __resetUuidCounter: () => {
      n = 0;
    },
  };
});

import { InvoicesService } from './invoices.service';
import type { InvoiceEntity } from '../common/entities/invoice.entity';

const uuidMock = jest.requireMock('uuid') as { __resetUuidCounter: () => void };

const FIXED_NOW = new Date('2026-07-04T10:00:00.000Z');

const ctx = {
  tenantId: 'tenant-uuid',
  userId: 'user-1',
  jwtToken: 'jwt',
  role: 'TenantAdmin',
  schoolId: 'school-uuid',
} as any;

const FEE_STRUCTURES = [
  {
    feeStructureId: 'fs-1',
    name: 'Monthly Tuition',
    amount: 1000,
    feeType: 'tuition',
    frequency: 'monthly', // NOT one_time → skips duplicate-detection scan
    gradeLevels: [],
    taxRate: 13,
    taxType: 'vat',
    version: 3,
  },
  {
    feeStructureId: 'fs-2',
    name: 'Transport Fee',
    amount: 500,
    feeType: 'transport',
    frequency: 'monthly',
    gradeLevels: [],
    taxRate: 0,
    taxType: undefined,
    version: 1,
  },
];

function makeDto(overrides: Record<string, unknown> = {}) {
  return {
    studentId: 'student-uuid',
    feeStructureIds: ['fs-1', 'fs-2'],
    academicYear: '2082-83',
    billingPeriod: '2083-03',
    dueDate: '2026-08-15',
    issuedDate: '2026-07-04',
    notes: 'Golden fixture',
    discounts: [{ feeStructureId: 'fs-1', amount: 100, reason: 'Sibling discount' }],
    customLineItems: [{ name: 'Annual picnic', amount: 250, feeType: 'miscellaneous' }],
    ...overrides,
  } as any;
}

/**
 * The pinned line items shared by both status variants. uuid consumption
 * order inside generate(): fee lines first (uuid-1, uuid-2), then the
 * custom line's own id (uuid-3), then the invoiceId (uuid-4). The ad-hoc
 * line's `feeStructureId` consumes NO v4 — it is derived from (feeType,
 * name) via v5 so that identical charges share it. Any new uuid consumed on
 * the standard path breaks this pin — that is the point.
 */
const GOLDEN_LINE_ITEMS = [
  {
    id: 'uuid-1',
    feeStructureId: 'fs-1',
    feeStructureVersion: 3,
    feeType: 'tuition',
    description: 'Monthly Tuition',
    amount: 1000,
    quantity: 1,
    discount: 100,
    discountReason: 'Sibling discount',
    taxRate: 13,
    taxType: 'vat',
    taxAmount: 117,
    total: 1017,
  },
  {
    id: 'uuid-2',
    feeStructureId: 'fs-2',
    feeStructureVersion: 1,
    feeType: 'transport',
    description: 'Transport Fee',
    amount: 500,
    quantity: 1,
    discount: 0,
    discountReason: undefined,
    taxRate: 0,
    taxType: undefined,
    taxAmount: 0,
    total: 500,
  },
  {
    id: 'uuid-3',
    // Derived from (feeType, normalized name) — NOT a fresh v4. Two invoices
    // carrying this same ad-hoc charge therefore share this id, which is what
    // lets the duplicate guard compare them.
    feeStructureId: 'v5-miscellaneous|annual picnic',
    feeStructureVersion: 1,
    feeType: 'miscellaneous',
    description: 'Annual picnic',
    amount: 250,
    quantity: 1,
    discount: 0,
    discountReason: undefined,
    taxRate: 0,
    taxType: undefined,
    taxAmount: 0,
    total: 250,
    isCustom: true,
  },
];

/**
 * The response-DTO projection of the same lines. Until 2026-11 `feeType` was
 * entity-side only: persisted, never emitted, so the revenue type an operator
 * was required to declare on an ad-hoc line could not be read by any
 * consumer. It is now part of the DTO; the rest of the projection is pinned
 * exactly as before.
 */
const GOLDEN_DTO_LINE_ITEMS = [
  {
    id: 'uuid-1',
    feeStructureId: 'fs-1',
    feeStructureVersion: 3,
    description: 'Monthly Tuition',
    amount: 1000,
    quantity: 1,
    discount: 100,
    discountReason: 'Sibling discount',
    taxRate: 13,
    taxType: 'vat',
    taxAmount: 117,
    total: 1017,
    feeType: 'tuition',
    isCustom: undefined,
  },
  {
    id: 'uuid-2',
    feeStructureId: 'fs-2',
    feeStructureVersion: 1,
    description: 'Transport Fee',
    amount: 500,
    quantity: 1,
    discount: 0,
    discountReason: undefined,
    taxRate: 0,
    taxType: undefined,
    taxAmount: 0,
    total: 500,
    feeType: 'transport',
    isCustom: undefined,
  },
  {
    id: 'uuid-3',
    feeStructureId: 'v5-miscellaneous|annual picnic',
    feeStructureVersion: 1,
    description: 'Annual picnic',
    amount: 250,
    quantity: 1,
    discount: 0,
    discountReason: undefined,
    taxRate: 0,
    taxType: undefined,
    taxAmount: 0,
    total: 250,
    feeType: 'miscellaneous',
    isCustom: true,
  },
];

const GOLDEN_TAX_SUMMARY = [
  { taxType: 'vat', taxableAmount: 900, taxRate: 13, taxAmount: 117 },
  { taxType: 'none', taxableAmount: 750, taxRate: 0, taxAmount: 0 },
];

const GOLDEN_ENTITY_DRAFT: Record<string, unknown> = {
  tenantId: 'tenant-uuid',
  entityKey: 'INVOICE#school-uuid#uuid-4',
  entityType: 'INVOICE',
  invoiceId: 'uuid-4',
  invoiceNumber: 'INV-2026-0001',
  studentAccountId: 'account-uuid',
  studentId: 'student-uuid',
  studentName: 'Aakriti Sharma',
  schoolId: 'school-uuid',
  schoolName: 'Test School',
  academicYear: '2082-83',
  billingPeriod: '2083-03',
  // FIN-2.5: the duplicate guard's comparable key; not in the response DTO.
  billingPeriodKey: '2083-03',
  periodClaimKeys: [
    'INVOICE_PERIOD#school-uuid#student-uuid#fs-1#2083-03',
    'INVOICE_PERIOD#school-uuid#student-uuid#fs-2#2083-03',
  ],
  lineItems: GOLDEN_LINE_ITEMS,
  subtotal: 1750,
  taxTotal: 117,
  discountTotal: 100,
  grandTotal: 1767,
  amountPaid: 0,
  amountDue: 1767,
  currency: 'NPR',
  dueDate: '2026-08-15',
  issuedDate: '2026-07-04',
  status: 'draft',
  notes: 'Golden fixture',
  taxSummary: GOLDEN_TAX_SUMMARY,
  enrollmentId: undefined,
  gradeLevel: '4',
  gradeLevelResolutionStatus: 'resolved',
  statusHistory: [],
  gsi1pk: 'TENANT#tenant-uuid#SCHOOL#school-uuid',
  gsi1sk: 'INVOICE#draft#2026-08-15',
  gsi2pk: 'TENANT#tenant-uuid#STUDENT#student-uuid',
  gsi2sk: 'INVOICE#2026-07-04',
  gsi3pk: 'TENANT#tenant-uuid#SCHOOL#school-uuid',
  gsi3sk: 'INVNUM#INV-2026-0001',
  gsi14pk: 'TENANT#tenant-uuid#SCHOOL#school-uuid#GRADE#4',
  gsi14sk: 'INVOICE#2026-07-04',
  createdAt: '2026-07-04T10:00:00.000Z',
  createdBy: 'user-1',
  updatedAt: '2026-07-04T10:00:00.000Z',
  updatedBy: 'user-1',
  version: 1,
};

const GOLDEN_DTO_DRAFT: Record<string, unknown> = {
  id: 'uuid-4',
  invoiceNumber: 'INV-2026-0001',
  studentAccountId: 'account-uuid',
  studentId: 'student-uuid',
  studentName: 'Aakriti Sharma',
  schoolId: 'school-uuid',
  schoolName: 'Test School',
  academicYear: '2082-83',
  billingPeriod: '2083-03',
  lineItems: GOLDEN_DTO_LINE_ITEMS,
  subtotal: 1750,
  taxTotal: 117,
  discountTotal: 100,
  grandTotal: 1767,
  amountPaid: 0,
  amountCredited: 0,
  amountDue: 1767,
  currency: 'NPR',
  dueDate: '2026-08-15',
  issuedDate: '2026-07-04',
  status: 'draft',
  isOverdue: false,
  notes: 'Golden fixture',
  taxSummary: GOLDEN_TAX_SUMMARY,
  enrollmentId: undefined,
  gradeLevel: '4',
  gradeLevelResolutionStatus: 'resolved',
  statusHistory: [],
  createdAt: '2026-07-04T10:00:00.000Z',
  updatedAt: '2026-07-04T10:00:00.000Z',
};

// The agreements switch reads the finance runtime flags (no tenant key here, so it stays on); serve them locally instead of from SSM.
const savedCoreFlags = process.env.CORE_FLAGS_JSON;
beforeAll(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); });
afterAll(() => { if (savedCoreFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedCoreFlags; });

describe('InvoicesService.generate — GOLDEN no-agreement output (FB-3.3)', () => {
  const ORIGINAL_FLAG = process.env.BILLING_AGREEMENTS_ENABLED;
  let service: InvoicesService;
  let dynamoDBClient: any;
  let studentAccountsService: any;
  let agreementResolver: { getActiveAgreementForStudent: jest.Mock };

  beforeEach(() => {
    jest.useFakeTimers({ now: FIXED_NOW });
    uuidMock.__resetUuidCounter();
    delete process.env.BILLING_AGREEMENTS_ENABLED;

    dynamoDBClient = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue(null),
      putItem: jest.fn().mockResolvedValue(undefined),
      transactWrite: jest.fn().mockResolvedValue(undefined),
      getTableName: jest.fn().mockReturnValue('t'),
      queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    };
    studentAccountsService = {
      getOrCreate: jest.fn().mockResolvedValue({
        accountId: 'account-uuid',
        studentId: 'student-uuid',
      }),
      recordLedgerEntry: jest.fn().mockResolvedValue(undefined),
    };
    agreementResolver = {
      getActiveAgreementForStudent: jest.fn().mockResolvedValue(null),
    };

    // Cast so this suite compiles against BOTH the pre-FB-3.3 8-param
    // constructor (golden pin proven on the unmodified service) and the
    // post-FB-3.3 9-param one (trailing optional agreementResolver).
    service = new (InvoicesService as any)(
      dynamoDBClient,
      { publishInvoiceGenerated: jest.fn().mockResolvedValue(undefined) } as any,
      {
        getStudentInfo: jest.fn().mockResolvedValue({
          studentId: 'student-uuid',
          firstName: 'Aakriti',
          lastName: 'Sharma',
          gradeLevel: '4',
        }),
        getSchoolName: jest.fn().mockResolvedValue('Test School'),
      } as any,
      { getCurrency: jest.fn().mockResolvedValue('NPR') } as any,
      { nextInvoiceNumber: jest.fn().mockResolvedValue('INV-2026-0001') } as any,
      { getFeeFamilies: jest.fn().mockResolvedValue(new Map()), getByIds: jest.fn().mockResolvedValue(FEE_STRUCTURES) } as any,
      studentAccountsService,
      { optimize: jest.fn(async (u: string) => u) } as any,
      agreementResolver as any,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    if (ORIGINAL_FLAG === undefined) delete process.env.BILLING_AGREEMENTS_ENABLED;
    else process.env.BILLING_AGREEMENTS_ENABLED = ORIGINAL_FLAG;
  });

  /**
   * A new invoice is written in ONE transaction with its invoice-number
   * claim and one period claim per fee: [number, period × 2, invoice], no bare put.
   */
  function putEntity(): InvoiceEntity {
    expect(dynamoDBClient.putItem).not.toHaveBeenCalled();
    const items = dynamoDBClient.transactWrite.mock.calls[0][1];
    expect(items).toHaveLength(4);
    expect(items.slice(1, 3).map((it: any) => it.Put.Item.entityKey)).toEqual(GOLDEN_ENTITY_DRAFT.periodClaimKeys);
    expect(items[0].Put).toEqual({
      TableName: 't',
      Item: {
        tenantId: 'tenant-uuid',
        entityKey: 'INVOICE_NUMBER#school-uuid#INV-2026-0001',
        entityType: 'INVOICE_NUMBER',
        invoiceId: 'uuid-4',
        createdAt: '2026-07-04T10:00:00.000Z',
      },
      ConditionExpression: 'attribute_not_exists(entityKey)',
    });
    return items[3].Put.Item as InvoiceEntity;
  }

  it('draft variant — entity + DTO match the pinned golden objects exactly', async () => {
    const dto = await service.generate('school-uuid', makeDto(), ctx);

    expect(putEntity()).toEqual(GOLDEN_ENTITY_DRAFT);
    expect(dto).toEqual(GOLDEN_DTO_DRAFT);
  });

  it('autoIssue variant — saved as the SAME draft, then issued with its debit in one transaction', async () => {
    const billingAccount = { accountId: 'account-uuid', studentId: 'student-uuid', balance: 0, version: 1 };
    dynamoDBClient.getItem.mockResolvedValue(billingAccount);
    const ledgerItems = [{ Put: { Item: { entityType: 'LEDGER_ENTRY' } } }, { Update: { Key: 'account' } }];
    studentAccountsService.buildLedgerEntryTransactItems = jest.fn().mockReturnValue({ ledgerEntry: { date: '2026-11-14' }, items: ledgerItems });
    (service as any).eventsService.publishInvoiceStatusChanged = jest.fn().mockResolvedValue(undefined);

    const dto = await service.generate('school-uuid', makeDto({ autoIssue: true }), ctx);

    // What is saved first is byte-identical to a plain draft: a failure in
    // the issuing transaction leaves a draft, never an unposted issued invoice.
    expect(putEntity()).toEqual(GOLDEN_ENTITY_DRAFT);
    expect(dto).toEqual({
      ...GOLDEN_DTO_DRAFT,
      status: 'issued',
      statusHistory: [
        {
          from: 'draft',
          to: 'issued',
          changedAt: '2026-07-04T10:00:00.000Z',
          changedBy: 'user-1',
        },
      ],
    });
    expect(studentAccountsService.recordLedgerEntry).not.toHaveBeenCalled();
    expect(studentAccountsService.buildLedgerEntryTransactItems).toHaveBeenCalledWith(
      billingAccount,
      'invoice',
      'uuid-4',
      'Invoice INV-2026-0001 issued',
      1767,
      0,
      ctx,
    );
    expect(dynamoDBClient.transactWrite).toHaveBeenCalledTimes(2);
    const items = dynamoDBClient.transactWrite.mock.calls[1][1];
    expect(items).toHaveLength(4);
    expect(items[3].Put.Item).toMatchObject({ entityType: 'FINANCE_AUDIT', action: 'invoice.issued' });
    expect(items[0].Update.ConditionExpression).toBe('#status = :draft AND #v = :currentVersion');
    expect(items.slice(1, 3)).toEqual(ledgerItems);
    // FIN-8.14: issuing records the ledger debit's day, and leaves the
    // draft's billing date alone.
    expect(items[0].Update.UpdateExpression).toContain('postedDate = :postedDate');
    expect(items[0].Update.ExpressionAttributeValues[':postedDate']).toBe('2026-11-14');
    expect(items[0].Update.UpdateExpression).not.toContain('issuedDate');
  });

  it('resolver wired and returning null → output identical to the pin (flag on)', async () => {
    const dto = await service.generate('school-uuid', makeDto(), ctx);

    expect(putEntity()).toEqual(GOLDEN_ENTITY_DRAFT);
    expect(dto).toEqual(GOLDEN_DTO_DRAFT);
    // No agreement provenance leaks onto the standard path — the fields
    // must be ABSENT (undefined), never 'catalog'-stamped (FB-3.2 back-compat).
    const entity = putEntity() as any;
    expect(entity.feeOverrideMode).toBeUndefined();
    expect(entity.agreementId).toBeUndefined();
    expect(entity.agreementVersion).toBeUndefined();
  });

  it("BILLING_AGREEMENTS_ENABLED='false' → resolver never consulted, output identical (FB-3.9 iii)", async () => {
    process.env.BILLING_AGREEMENTS_ENABLED = 'false';

    const dto = await service.generate('school-uuid', makeDto(), ctx);

    expect(agreementResolver.getActiveAgreementForStudent).not.toHaveBeenCalled();
    expect(putEntity()).toEqual(GOLDEN_ENTITY_DRAFT);
    expect(dto).toEqual(GOLDEN_DTO_DRAFT);
  });
});
