/**
 * FB-4.5 consumer sweep — every reader of payment.invoiceId /
 * studentAccountId / studentId tolerates the multi-target null shape.
 *
 * Covers: getReceipt JSON (per-invoice breakdown), listBySchool
 * enrichment, listByInvoice contains() matching, CSV export row,
 * gateway-path guards (completePayment / resolveSessionContext), and
 * RefundsService.create's invoice-based student resolution.
 */

import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { RefundsService } from '../refunds/refunds.service';
import type { PaymentEntity } from '../common/entities/payment.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';

const TENANT_ID = 'tenant-uuid';
const SCHOOL_ID = '44444444-4444-4444-8444-444444444444';
const INVOICE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INVOICE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PAYMENT_ID = 'multi-pay-uuid';

const ctx = { tenantId: TENANT_ID, userId: 'user-1', jwtToken: 'jwt', role: 'TenantAdmin', schoolId: SCHOOL_ID } as any;

function multiPaymentEntity(overrides: Partial<PaymentEntity> = {}): PaymentEntity {
  return {
    tenantId: TENANT_ID,
    entityKey: `PAYMENT#${SCHOOL_ID}#${PAYMENT_ID}`,
    entityType: 'PAYMENT',
    paymentId: PAYMENT_ID,
    invoiceId: null,
    studentAccountId: null,
    studentId: null,
    familyId: '55555555-dddd-4ddd-8ddd-555555555555',
    schoolId: SCHOOL_ID,
    amount: 2500,
    currency: 'NPR',
    gateway: 'cash',
    status: 'completed',
    paidAt: '2026-07-15T00:00:00Z',
    paidBy: 'operator-name',
    receiptNumber: 'RCP-2026-0900',
    metadata: {},
    refunds: [],
    applications: [
      { targetType: 'invoice', invoiceId: INVOICE_A, amount: 1000 },
      { targetType: 'invoice', invoiceId: INVOICE_B, amount: 1500 },
    ],
    applicationInvoiceIds: [INVOICE_A, INVOICE_B],
    gsi1pk: '', gsi1sk: '',
    createdAt: '2026-07-15T00:00:00Z',
    createdBy: 'user-1',
    updatedAt: '2026-07-15T00:00:00Z',
    updatedBy: 'user-1',
    version: 1,
    ...overrides,
  } as PaymentEntity;
}

function singlePaymentEntity(): PaymentEntity {
  return multiPaymentEntity({
    paymentId: 'single-pay-uuid',
    entityKey: `PAYMENT#${SCHOOL_ID}#single-pay-uuid`,
    invoiceId: INVOICE_A,
    studentAccountId: 'acct-1',
    studentId: 'student-1-uuid',
    familyId: undefined,
    amount: 1000,
    applications: [{ targetType: 'invoice', invoiceId: INVOICE_A, amount: 1000 }],
    applicationInvoiceIds: undefined,
    gsi2pk: `TENANT#${TENANT_ID}#STUDENT#student-1-uuid`,
    gsi2sk: 'PAYMENT#2026-07-15T00:00:00Z',
  } as Partial<PaymentEntity>);
}

function invoiceEntity(invoiceId: string, studentId: string, studentName: string, invoiceNumber: string): InvoiceEntity {
  return {
    tenantId: TENANT_ID,
    entityKey: `INVOICE#${SCHOOL_ID}#${invoiceId}`,
    entityType: 'INVOICE',
    invoiceId,
    invoiceNumber,
    studentAccountId: `acct-${studentId}`,
    studentId,
    studentName,
    schoolId: SCHOOL_ID,
    schoolName: 'Test School',
    academicYear: '2025-2026',
    lineItems: [],
    subtotal: 1000, taxTotal: 0, discountTotal: 0, grandTotal: 1000,
    amountPaid: 1000, amountDue: 0,
    currency: 'NPR',
    dueDate: '2026-08-15', issuedDate: '2026-07-15',
    status: 'paid',
    gsi1pk: '', gsi1sk: '', gsi2pk: '', gsi2sk: '', gsi3pk: '', gsi3sk: '',
    createdAt: '', createdBy: '', updatedAt: '', updatedBy: '', version: 2,
  } as InvoiceEntity;
}

function buildService(rows: Map<string, any>, queryItems: PaymentEntity[] = []) {
  const dynamoDBClient: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockImplementation(async (_c: any, _t: string, k: string) => rows.get(k) ?? null),
    batchGetItems: jest.fn().mockImplementation(async (_c: any, keys: Array<{ entityKey: string }>) =>
      keys.map(k => rows.get(k.entityKey)).filter(Boolean),
    ),
    queryGSI: jest.fn().mockResolvedValue({ items: queryItems, hasMore: false }),
    getTableName: jest.fn().mockReturnValue('edforge-finance-test'),
  };
  const identityClient: any = {
    getStudentInfo: jest.fn().mockResolvedValue(null),
    getUserDisplayName: jest.fn().mockResolvedValue(null),
    getLinkedStudentIds: jest.fn().mockResolvedValue([]),
  };
  const service = new PaymentsService(
    dynamoDBClient,
    {} as any,
    {} as any,
    { getEntity: jest.fn(), get: jest.fn() } as any,
    {} as any,
    {} as any,
    {} as any,
    identityClient,
    { optimize: jest.fn(async (u: any) => u) } as any,
  );
  return { service, dynamoDBClient, identityClient };
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('getReceipt — multi-target JSON breakdown (FB-4.5)', () => {
  const rows = () => new Map<string, any>([
    [`PAYMENT#${SCHOOL_ID}#${PAYMENT_ID}`, multiPaymentEntity()],
    [`INVOICE#${SCHOOL_ID}#${INVOICE_A}`, invoiceEntity(INVOICE_A, 'student-1-uuid', 'Sunita Rai', 'INV-2083-0041')],
    [`INVOICE#${SCHOOL_ID}#${INVOICE_B}`, invoiceEntity(INVOICE_B, 'student-2-uuid', 'Bikash Rai', 'INV-2083-0042')],
  ]);

  it('renders one line per target invoice with invoiceNumber + student + allocated amount; totals collapse to payment amount', async () => {
    const { service, dynamoDBClient } = buildService(rows());
    const receipt = await service.getReceipt(SCHOOL_ID, PAYMENT_ID, ctx);

    // ONE batch fetch for invoice numbers — not N GetItems.
    expect(dynamoDBClient.batchGetItems).toHaveBeenCalledTimes(1);

    expect(receipt.receiptNumber).toBe('RCP-2026-0900');
    expect(receipt.invoiceNumber).toBe('2 invoices');
    expect(receipt.studentName).toBe('Sunita Rai, Bikash Rai');
    // Receipt contract requires a single studentId — FIRST target's (canonical order).
    expect(receipt.studentId).toBe('student-1-uuid');
    expect(receipt.lineItems).toEqual([
      { description: 'Invoice INV-2083-0041 — Sunita Rai', amount: 1000, taxAmount: 0, total: 1000 },
      { description: 'Invoice INV-2083-0042 — Bikash Rai', amount: 1500, taxAmount: 0, total: 1500 },
    ]);
    expect(receipt.subtotal).toBe(2500);
    expect(receipt.taxTotal).toBe(0);
    expect(receipt.discountTotal).toBe(0);
    expect(receipt.grandTotal).toBe(2500);
    expect(receipt.taxBreakdown).toEqual({ taxableAmount: 2500, taxAmount: 0 });
    expect(receipt.paidBy).toBe('operator-name');
  });

  it('404s when a target invoice row is missing (payment must never reference a missing invoice)', async () => {
    const r = rows();
    r.delete(`INVOICE#${SCHOOL_ID}#${INVOICE_B}`);
    const { service } = buildService(r);
    await expect(service.getReceipt(SCHOOL_ID, PAYMENT_ID, ctx)).rejects.toThrow(NotFoundException);
  });

  it('still 400s for a multi payment that never completed (shared guard)', async () => {
    const r = rows();
    r.set(`PAYMENT#${SCHOOL_ID}#${PAYMENT_ID}`, multiPaymentEntity({ status: 'pending', receiptNumber: null }));
    const { service } = buildService(r);
    await expect(service.getReceipt(SCHOOL_ID, PAYMENT_ID, ctx)).rejects.toThrow(BadRequestException);
  });

  it('a voided multi payment has a receipt that says so', async () => {
    const r = rows();
    r.set(`PAYMENT#${SCHOOL_ID}#${PAYMENT_ID}`, multiPaymentEntity({
      status: 'cancelled', metadata: { voidReason: 'wrong family', voidedAt: '2026-05-03T00:00:00.000Z' },
    }));
    const { service } = buildService(r);
    const receipt = await service.getReceipt(SCHOOL_ID, PAYMENT_ID, ctx);
    expect(receipt).toMatchObject({ status: 'cancelled', voidedAt: '2026-05-03T00:00:00.000Z', voidReason: 'wrong family' });
  });

  it('review F3 — multi-target ownership targets: EVERY DISTINCT target studentId, in application order', async () => {
    const { service } = buildService(rows());
    const { receipt, ownershipStudentIds } = await service.getReceiptWithOwnershipTargets(
      SCHOOL_ID,
      PAYMENT_ID,
      ctx,
    );
    expect(ownershipStudentIds).toEqual(['student-1-uuid', 'student-2-uuid']);
    // Receipt payload unchanged — first target stays display plumbing only.
    expect(receipt.studentId).toBe('student-1-uuid');
  });

  it('review F3 — duplicate target students collapse to one ownership id (two invoices, same sibling)', async () => {
    const r = new Map<string, any>([
      [`PAYMENT#${SCHOOL_ID}#${PAYMENT_ID}`, multiPaymentEntity()],
      [`INVOICE#${SCHOOL_ID}#${INVOICE_A}`, invoiceEntity(INVOICE_A, 'student-1-uuid', 'Sunita Rai', 'INV-2083-0041')],
      [`INVOICE#${SCHOOL_ID}#${INVOICE_B}`, invoiceEntity(INVOICE_B, 'student-1-uuid', 'Sunita Rai', 'INV-2083-0042')],
    ]);
    const { service } = buildService(r);
    const { ownershipStudentIds } = await service.getReceiptWithOwnershipTargets(
      SCHOOL_ID,
      PAYMENT_ID,
      ctx,
    );
    expect(ownershipStudentIds).toEqual(['student-1-uuid']);
  });

  it('review F3 — single-target payment returns exactly the invoice studentId (legacy check byte-identical)', async () => {
    const single = singlePaymentEntity();
    const { service } = buildService(new Map<string, any>([[single.entityKey, single]]));
    // Single-target path projects line items from the parent invoice DTO.
    (service as any).invoicesService.get = jest.fn().mockResolvedValue({
      invoiceNumber: 'INV-2083-0041',
      studentId: 'student-1-uuid',
      studentName: 'Sunita Rai',
      schoolName: 'Test School',
      lineItems: [],
      subtotal: 1000,
      taxTotal: 0,
      discountTotal: 0,
      grandTotal: 1000,
    });

    const { receipt, ownershipStudentIds } = await service.getReceiptWithOwnershipTargets(
      SCHOOL_ID,
      'single-pay-uuid',
      ctx,
    );
    expect(ownershipStudentIds).toEqual(['student-1-uuid']);
    expect(receipt.studentId).toBe('student-1-uuid');
  });
});

describe('getReceipt — a payment with no invoice at all (previous balance only)', () => {
  const STUDENT = '77777777-7777-4777-8777-777777777777';
  const rows = () => new Map<string, any>([
    [`PAYMENT#${SCHOOL_ID}#${PAYMENT_ID}`, {
      ...multiPaymentEntity(),
      amount: 1000,
      studentAccountId: 'acct-1',
      studentId: STUDENT,
      applicationInvoiceIds: [],
      applications: [{ targetType: 'opening_balance', amount: 1000, studentId: STUDENT }],
    }],
    [`BILLING_ACCOUNT#${SCHOOL_ID}#${STUDENT}`, { accountId: 'acct-1', studentId: STUDENT, studentName: 'Chandra Rai' }],
  ]);

  it('lists the previous balance as its one line, with the school name looked up', async () => {
    const { service, dynamoDBClient, identityClient } = buildService(rows());
    identityClient.getSchoolName = jest.fn().mockResolvedValue('Saraswati School');

    const { receipt, ownershipStudentIds } = await service.getReceiptWithOwnershipTargets(SCHOOL_ID, PAYMENT_ID, ctx);

    expect(dynamoDBClient.batchGetItems).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({
      invoiceNumber: 'Previous dues',
      studentName: 'Chandra Rai',
      studentId: STUDENT,
      schoolName: 'Saraswati School',
      subtotal: 1000,
      grandTotal: 1000,
    });
    expect(receipt.lineItems).toEqual([
      { description: 'Previous dues — Chandra Rai', amount: 1000, taxAmount: 0, total: 1000 },
    ]);
    // A parent must own this student to see the receipt.
    expect(ownershipStudentIds).toEqual([STUDENT]);
  });

  it('still produces the receipt when the school name lookup fails', async () => {
    const { service, identityClient } = buildService(rows());
    identityClient.getSchoolName = jest.fn().mockRejectedValue(new Error('identity down'));

    const receipt = await service.getReceipt(SCHOOL_ID, PAYMENT_ID, ctx);

    expect(receipt.schoolName).toBe('');
    expect(receipt.lineItems).toHaveLength(1);
  });
});

describe('list consumers — null-invoiceId tolerance (FB-4.5)', () => {
  it('listBySchool: multi rows list without single-invoice enrichment; batch keys exclude nulls', async () => {
    const single = singlePaymentEntity();
    const multi = multiPaymentEntity();
    const rows = new Map<string, any>([
      [`INVOICE#${SCHOOL_ID}#${INVOICE_A}`, invoiceEntity(INVOICE_A, 'student-1-uuid', 'Sunita Rai', 'INV-2083-0041')],
    ]);
    const { service, dynamoDBClient } = buildService(rows, [single, multi]);

    const result = await service.listBySchool(SCHOOL_ID, ctx);

    expect(dynamoDBClient.batchGetItems).toHaveBeenCalledTimes(1);
    const keys = dynamoDBClient.batchGetItems.mock.calls[0][1];
    expect(keys.map((k: any) => k.entityKey).sort()).toEqual(
      [`INVOICE#${SCHOOL_ID}#${INVOICE_A}`, `INVOICE#${SCHOOL_ID}#${INVOICE_B}`].sort(),
    );

    const singleDto = result.items.find(i => i.id === 'single-pay-uuid')!;
    expect(singleDto.invoiceNumber).toBe('INV-2083-0041');
    expect(singleDto.studentName).toBe('Sunita Rai');

    const multiDto = result.items.find(i => i.id === PAYMENT_ID)!;
    expect(multiDto.invoiceId).toBeNull();
    expect(multiDto.studentAccountId).toBeNull();
    expect(multiDto.familyId).toBe('55555555-dddd-4ddd-8ddd-555555555555');
    expect(multiDto.applications).toHaveLength(2);
    // INVOICE_B's row is missing: the page still lists, that row unnamed.
    expect(multiDto.targets).toBeUndefined();
    expect(multiDto.studentName).toBeUndefined();
    expect(multiDto.invoiceNumber).toBeUndefined();
  });

  it('listByInvoice: filter matches the scalar OR the denormalized applicationInvoiceIds list', async () => {
    const { service, dynamoDBClient } = buildService(new Map(), [multiPaymentEntity()]);
    await service.listByInvoice(SCHOOL_ID, INVOICE_A, ctx);

    const call = dynamoDBClient.queryGSI.mock.calls[0];
    expect(call[5]).toBe('invoiceId = :invoiceId OR contains(applicationInvoiceIds, :invoiceId) OR contains(discountInvoiceIds, :invoiceId)');
    expect(call[6]).toEqual({ ':invoiceId': INVOICE_A });
  });

  it('CSV export: a family row names both students and "2 invoices"', async () => {
    const rows = new Map<string, any>([
      [`INVOICE#${SCHOOL_ID}#${INVOICE_A}`, invoiceEntity(INVOICE_A, 'student-1-uuid', 'Sunita Rai', 'INV-2083-0041')],
      [`INVOICE#${SCHOOL_ID}#${INVOICE_B}`, invoiceEntity(INVOICE_B, 'student-2-uuid', 'Bikash Rai', 'INV-2083-0042')],
    ]);
    const { service, dynamoDBClient } = buildService(rows, [singlePaymentEntity(), multiPaymentEntity()]);

    const csvRows: string[] = [];
    for await (const row of service.streamPaymentsCsvRows(SCHOOL_ID, ctx)) {
      csvRows.push(row);
    }
    expect(csvRows.join('')).toContain('"Sunita Rai, Bikash Rai",2 invoices,');
    expect(dynamoDBClient.batchGetItems).toHaveBeenCalledTimes(1);
    expect(csvRows.join('')).toContain(',INV-2083-0041,');
  });
});

describe('gateway paths — nullable-field guards (FB-4.4 assertion)', () => {
  it('resolveSessionContext fails closed for a session pointing at a null-studentId payment', async () => {
    const rows = new Map<string, any>([
      ['PAYMENT_SESSION#sess-1', { paymentId: PAYMENT_ID, schoolId: SCHOOL_ID, invoiceId: INVOICE_A }],
      [`PAYMENT#${SCHOOL_ID}#${PAYMENT_ID}`, multiPaymentEntity()],
    ]);
    const { service, dynamoDBClient } = buildService(rows);
    // Session key shape comes from EntityKeyBuilder — mirror it via the mock:
    dynamoDBClient.getItem.mockImplementation(async (_c: any, _t: string, k: string) =>
      k.includes('SESSION') ? rows.get('PAYMENT_SESSION#sess-1') && { ...rows.get('PAYMENT_SESSION#sess-1'), studentId: undefined } : rows.get(k) ?? null,
    );
    // Force the fallback path (no studentId on session) → payment lookup → null studentId → 404.
    await expect(service.resolveSessionContext('sess-1', ctx)).rejects.toThrow(NotFoundException);
  });
});

describe('RefundsService.create — multi-target payment fallback (FB-4.5)', () => {
  it('resolves studentId from the named invoice when payment.studentId is null', async () => {
    const rows = new Map<string, any>([
      [`PAYMENT#${SCHOOL_ID}#${PAYMENT_ID}`, multiPaymentEntity()],
      [`INVOICE#${SCHOOL_ID}#${INVOICE_B}`, invoiceEntity(INVOICE_B, 'student-2-uuid', 'Bikash Rai', 'INV-2083-0042')],
    ]);
    const dynamoDBClient: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockImplementation(async (_c: any, _t: string, k: string) => rows.get(k) ?? null),
      putItemWithAudit: jest.fn().mockResolvedValue(undefined),
      getTableName: jest.fn().mockReturnValue('edforge-finance-test'),
    };
    const refunds = new RefundsService(
      Object.assign(dynamoDBClient, { queryGSI: dynamoDBClient.queryGSI ?? jest.fn().mockResolvedValue({ items: [], hasMore: false }) }),
      {} as any,
      {} as any,
    );
    jest.spyOn((refunds as any).auditLogger, 'log').mockImplementation(() => {});

    const dto = await refunds.create(
      SCHOOL_ID,
      { paymentId: PAYMENT_ID, invoiceId: INVOICE_B, amount: 1500, reason: 'sibling overbilled' } as any,
      ctx,
    );

    expect(dto.studentId).toBe('student-2-uuid');
    const putArg = dynamoDBClient.putItemWithAudit.mock.calls[0][1];
    expect(putArg.studentId).toBe('student-2-uuid');
  });

  it('404s when the named invoice does not exist (no silent null studentId)', async () => {
    const rows = new Map<string, any>([
      [`PAYMENT#${SCHOOL_ID}#${PAYMENT_ID}`, multiPaymentEntity()],
    ]);
    const dynamoDBClient: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockImplementation(async (_c: any, _t: string, k: string) => rows.get(k) ?? null),
      putItemWithAudit: jest.fn(),
      getTableName: jest.fn().mockReturnValue('edforge-finance-test'),
    };
    const refunds = new RefundsService(
      Object.assign(dynamoDBClient, { queryGSI: dynamoDBClient.queryGSI ?? jest.fn().mockResolvedValue({ items: [], hasMore: false }) }),
      {} as any,
      {} as any,
    );
    await expect(
      refunds.create(SCHOOL_ID, { paymentId: PAYMENT_ID, invoiceId: INVOICE_B, amount: 100, reason: 'x' } as any, ctx),
    ).rejects.toThrow(NotFoundException);
    expect(dynamoDBClient.putItemWithAudit).not.toHaveBeenCalled();
  });

  it('review NOTE-B — 400 INVALID_REFUND_TARGET when dto.invoiceId is not one of the payment targets', async () => {
    const rows = new Map<string, any>([
      [`PAYMENT#${SCHOOL_ID}#${PAYMENT_ID}`, multiPaymentEntity()],
      // The stray invoice EXISTS — existence is not the failure mode;
      // it simply was never settled by this payment.
      [`INVOICE#${SCHOOL_ID}#stray-invoice-uuid`, invoiceEntity('stray-invoice-uuid', 'student-9-uuid', 'Unrelated Kid', 'INV-2083-0999')],
    ]);
    const dynamoDBClient: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockImplementation(async (_c: any, _t: string, k: string) => rows.get(k) ?? null),
      putItemWithAudit: jest.fn(),
      getTableName: jest.fn().mockReturnValue('edforge-finance-test'),
    };
    const refunds = new RefundsService(
      Object.assign(dynamoDBClient, { queryGSI: dynamoDBClient.queryGSI ?? jest.fn().mockResolvedValue({ items: [], hasMore: false }) }),
      {} as any,
      {} as any,
    );

    let thrown: any;
    try {
      await refunds.create(
        SCHOOL_ID,
        { paymentId: PAYMENT_ID, invoiceId: 'stray-invoice-uuid', amount: 100, reason: 'x' } as any,
        ctx,
      );
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(BadRequestException);
    expect(thrown.getResponse().code).toBe('INVALID_REFUND_TARGET');
    expect(dynamoDBClient.putItemWithAudit).not.toHaveBeenCalled();
  });

  it('review NOTE-B — falls back to applications[].invoiceId when applicationInvoiceIds is absent (target accepted)', async () => {
    const rows = new Map<string, any>([
      [`PAYMENT#${SCHOOL_ID}#${PAYMENT_ID}`, multiPaymentEntity({ applicationInvoiceIds: undefined } as any)],
      [`INVOICE#${SCHOOL_ID}#${INVOICE_B}`, invoiceEntity(INVOICE_B, 'student-2-uuid', 'Bikash Rai', 'INV-2083-0042')],
    ]);
    const dynamoDBClient: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockImplementation(async (_c: any, _t: string, k: string) => rows.get(k) ?? null),
      putItemWithAudit: jest.fn().mockResolvedValue(undefined),
      getTableName: jest.fn().mockReturnValue('edforge-finance-test'),
    };
    const refunds = new RefundsService(
      Object.assign(dynamoDBClient, { queryGSI: dynamoDBClient.queryGSI ?? jest.fn().mockResolvedValue({ items: [], hasMore: false }) }),
      {} as any,
      {} as any,
    );
    jest.spyOn((refunds as any).auditLogger, 'log').mockImplementation(() => {});

    const dto = await refunds.create(
      SCHOOL_ID,
      { paymentId: PAYMENT_ID, invoiceId: INVOICE_B, amount: 100, reason: 'x' } as any,
      ctx,
    );
    expect(dto.studentId).toBe('student-2-uuid');
  });

  it('single-target payment keeps the direct payment.studentId path (no invoice fetch)', async () => {
    const single = singlePaymentEntity();
    const rows = new Map<string, any>([[single.entityKey, single]]);
    const dynamoDBClient: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockImplementation(async (_c: any, _t: string, k: string) => rows.get(k) ?? null),
      putItemWithAudit: jest.fn().mockResolvedValue(undefined),
      getTableName: jest.fn().mockReturnValue('edforge-finance-test'),
    };
    const refunds = new RefundsService(
      Object.assign(dynamoDBClient, { queryGSI: dynamoDBClient.queryGSI ?? jest.fn().mockResolvedValue({ items: [], hasMore: false }) }),
      {} as any,
      {} as any,
    );
    jest.spyOn((refunds as any).auditLogger, 'log').mockImplementation(() => {});

    const dto = await refunds.create(
      SCHOOL_ID,
      { paymentId: 'single-pay-uuid', invoiceId: INVOICE_A, amount: 100, reason: 'x' } as any,
      ctx,
    );
    expect(dto.studentId).toBe('student-1-uuid');
    // Only the payment row was fetched — no invoice lookup needed.
    expect(dynamoDBClient.getItem).toHaveBeenCalledTimes(1);
  });
});

describe('getWithOwnershipTargets — round-3 B1 payment-detail ownership', () => {
  const rows = () => new Map<string, any>([
    [`PAYMENT#${SCHOOL_ID}#${PAYMENT_ID}`, multiPaymentEntity()],
    [`INVOICE#${SCHOOL_ID}#${INVOICE_A}`, invoiceEntity(INVOICE_A, 'student-1-uuid', 'Sunita Rai', 'INV-2083-0041')],
    [`INVOICE#${SCHOOL_ID}#${INVOICE_B}`, invoiceEntity(INVOICE_B, 'student-2-uuid', 'Bikash Rai', 'INV-2083-0042')],
  ]);

  it('round-3 B1 — multi-target: every DISTINCT target studentId via ONE batch fetch', async () => {
    const { service, dynamoDBClient } = buildService(rows());

    const { payment, ownershipStudentIds } = await service.getWithOwnershipTargets(
      SCHOOL_ID, PAYMENT_ID, ctx,
    );

    expect(ownershipStudentIds).toEqual(['student-1-uuid', 'student-2-uuid']);
    expect(payment.id).toBe(PAYMENT_ID);
    expect(dynamoDBClient.batchGetItems).toHaveBeenCalledTimes(1);
  });

  it('round-3 B1 — duplicate target students collapse to one ownership id', async () => {
    const r = new Map<string, any>([
      [`PAYMENT#${SCHOOL_ID}#${PAYMENT_ID}`, multiPaymentEntity()],
      [`INVOICE#${SCHOOL_ID}#${INVOICE_A}`, invoiceEntity(INVOICE_A, 'student-1-uuid', 'Sunita Rai', 'INV-2083-0041')],
      [`INVOICE#${SCHOOL_ID}#${INVOICE_B}`, invoiceEntity(INVOICE_B, 'student-1-uuid', 'Sunita Rai', 'INV-2083-0042')],
    ]);
    const { service } = buildService(r);

    const { ownershipStudentIds } = await service.getWithOwnershipTargets(SCHOOL_ID, PAYMENT_ID, ctx);
    expect(ownershipStudentIds).toEqual(['student-1-uuid']);
  });

  it('round-3 B1 — single-target: exactly the payment row studentId (legacy single check)', async () => {
    const single = singlePaymentEntity();
    const { service, dynamoDBClient } = buildService(new Map<string, any>([[single.entityKey, single]]));

    const { ownershipStudentIds } = await service.getWithOwnershipTargets(
      SCHOOL_ID, 'single-pay-uuid', ctx,
    );

    expect(ownershipStudentIds).toEqual(['student-1-uuid']);
    // One batched read, for the display targets.
    expect(dynamoDBClient.batchGetItems).toHaveBeenCalledTimes(1);
  });

  it("round-3 B1 — single-target with MISSING studentId → [''] not-owned sentinel (falsy-skip hardened)", async () => {
    const legacy = multiPaymentEntity({
      paymentId: 'legacy-pay-uuid',
      entityKey: `PAYMENT#${SCHOOL_ID}#legacy-pay-uuid`,
      invoiceId: INVOICE_A,
      studentAccountId: 'acct-1',
      studentId: null,
      familyId: undefined,
      applications: undefined,
      applicationInvoiceIds: undefined,
    } as Partial<PaymentEntity>);
    const { service } = buildService(new Map<string, any>([[legacy.entityKey, legacy]]));

    const { ownershipStudentIds } = await service.getWithOwnershipTargets(
      SCHOOL_ID, 'legacy-pay-uuid', ctx,
    );

    // '' is an id no caller can own — enforceStudentOwnership 403s
    // parent-scoped callers instead of the pre-fix silent skip; staff
    // bypass (role check) is unaffected.
    expect(ownershipStudentIds).toEqual(['']);
  });

  it('round-3 B1 — 404s when the payment row is missing', async () => {
    const { service } = buildService(new Map());
    await expect(service.getWithOwnershipTargets(SCHOOL_ID, PAYMENT_ID, ctx)).rejects.toThrow(
      NotFoundException,
    );
  });
});

describe('listByInvoice — round-3 B2 parent-scope multi-target redaction', () => {
  const invoiceRows = () => new Map<string, any>([
    [`INVOICE#${SCHOOL_ID}#${INVOICE_A}`, invoiceEntity(INVOICE_A, 'student-1-uuid', 'Sunita Rai', 'INV-2083-0041')],
    [`INVOICE#${SCHOOL_ID}#${INVOICE_B}`, invoiceEntity(INVOICE_B, 'student-2-uuid', 'Bikash Rai', 'INV-2083-0042')],
  ]);

  it('round-3 B2 — staff callers (no parentScoped flag): full rows, no linked-students lookup', async () => {
    const { service, identityClient } = buildService(invoiceRows(), [multiPaymentEntity()]);

    const items = await service.listByInvoice(SCHOOL_ID, INVOICE_A, ctx);

    expect(items).toHaveLength(1);
    expect(items[0].applications).toHaveLength(2);
    expect(items[0].familyId).toBe('55555555-dddd-4ddd-8ddd-555555555555');
    expect(identityClient.getLinkedStudentIds).not.toHaveBeenCalled();
  });

  it('round-3 B2 — parent owning ALL targets keeps the full row', async () => {
    const { service, identityClient } = buildService(invoiceRows(), [multiPaymentEntity()]);
    identityClient.getLinkedStudentIds.mockResolvedValue(['student-1-uuid', 'student-2-uuid']);

    const items = await service.listByInvoice(SCHOOL_ID, INVOICE_A, ctx, { parentScoped: true });

    expect(items[0].applications).toHaveLength(2);
    expect(items[0].familyId).toBe('55555555-dddd-4ddd-8ddd-555555555555');
  });

  it('round-3 B2 — parent NOT owning all targets: multi row redacted, single rows + own fields untouched', async () => {
    const single = singlePaymentEntity();
    const { service, identityClient } = buildService(invoiceRows(), [single, multiPaymentEntity()]);
    identityClient.getLinkedStudentIds.mockResolvedValue(['student-1-uuid']); // owns one sibling only

    const items = await service.listByInvoice(SCHOOL_ID, INVOICE_A, ctx, { parentScoped: true });

    expect(items).toHaveLength(2);
    // Single-target row untouched (regression).
    expect(items[0].applications).toHaveLength(1);
    // Multi row: applications[]/familyId omitted; own fields kept.
    expect(items[1].applications).toBeUndefined();
    expect(items[1].familyId).toBeUndefined();
    expect(items[1].amount).toBe(2500);
    expect(items[1].receiptNumber).toBe('RCP-2026-0900');
    expect(items[1].status).toBe('completed');
    // applicationInvoiceIds is entity-internal — never on ANY mapped row.
    for (const item of items) {
      expect((item as any).applicationInvoiceIds).toBeUndefined();
    }
  });

  it('a previous-balance leg for a student the parent is not linked to redacts the row', async () => {
    // Both invoices are student 1's; the payment also paid student 2's arrears.
    const r = invoiceRows();
    r.set(`INVOICE#${SCHOOL_ID}#${INVOICE_B}`, invoiceEntity(INVOICE_B, 'student-1-uuid', 'Sunita Rai', 'INV-2083-0042'));
    const payment = multiPaymentEntity();
    payment.applications = [
      ...payment.applications!,
      { targetType: 'opening_balance', studentId: 'student-2-uuid', amount: 700 },
    ];
    const { service, identityClient } = buildService(r, [payment]);
    identityClient.getLinkedStudentIds.mockResolvedValue(['student-1-uuid']);

    const items = await service.listByInvoice(SCHOOL_ID, INVOICE_A, ctx, { parentScoped: true });

    expect(items[0].applications).toBeUndefined();
    expect(items[0].familyId).toBeUndefined();

    identityClient.getLinkedStudentIds.mockResolvedValue(['student-1-uuid', 'student-2-uuid']);
    const whole = await service.listByInvoice(SCHOOL_ID, INVOICE_A, ctx, { parentScoped: true });
    expect(whole[0].applications).toHaveLength(3);
  });

  it('a redacted row names only the parent\'s own student: targets, studentName and studentId are limited', async () => {
    const { service, identityClient } = buildService(invoiceRows(), [multiPaymentEntity()]);
    identityClient.getLinkedStudentIds.mockResolvedValue(['student-1-uuid']);

    const [row] = await service.listByInvoice(SCHOOL_ID, INVOICE_A, ctx, { parentScoped: true });

    expect(row.targets).toEqual([
      expect.objectContaining({ kind: 'invoice', invoiceId: INVOICE_A, studentId: 'student-1-uuid', studentName: 'Sunita Rai' }),
    ]);
    expect(row.studentName).toBe('Sunita Rai');
    expect(row.studentId).toBe('student-1-uuid');
    expect(row.invoiceNumber).toBe('INV-2083-0041');
    expect(JSON.stringify(row)).not.toContain('student-2-uuid');
    expect(JSON.stringify(row)).not.toContain('Bikash');
  });

  it('a parent owning every target sees every target and the joined names', async () => {
    const { service, identityClient } = buildService(invoiceRows(), [multiPaymentEntity()]);
    identityClient.getLinkedStudentIds.mockResolvedValue(['student-1-uuid', 'student-2-uuid']);

    const [row] = await service.listByInvoice(SCHOOL_ID, INVOICE_A, ctx, { parentScoped: true });

    expect(row.targets).toHaveLength(2);
    expect(row.studentName).toBe('Sunita Rai, Bikash Rai');
    expect(row.invoiceNumber).toBeNull();
  });

  it('a linked-students failure fails closed: no sibling target or name survives', async () => {
    const { service, identityClient } = buildService(invoiceRows(), [multiPaymentEntity()]);
    identityClient.getLinkedStudentIds.mockResolvedValue([]);

    const [row] = await service.listByInvoice(SCHOOL_ID, INVOICE_A, ctx, { parentScoped: true });

    expect(row.targets).toBeUndefined();
    expect(row.studentName).toBeUndefined();
    expect(row.studentId).toBeUndefined();
    expect(row.invoiceNumber).toBeNull();
  });

  it('staff see the full targets of a family row', async () => {
    const { service, identityClient } = buildService(invoiceRows(), [multiPaymentEntity()]);

    const [row] = await service.listByInvoice(SCHOOL_ID, INVOICE_A, ctx);

    expect(row.targets?.map(t => t.studentName)).toEqual(['Sunita Rai', 'Bikash Rai']);
    expect(identityClient.getLinkedStudentIds).not.toHaveBeenCalled();
  });

  it('round-3 B2 — unresolvable target invoice fails CLOSED to redaction', async () => {
    const r = invoiceRows();
    r.delete(`INVOICE#${SCHOOL_ID}#${INVOICE_B}`);
    const { service, identityClient } = buildService(r, [multiPaymentEntity()]);
    identityClient.getLinkedStudentIds.mockResolvedValue(['student-1-uuid', 'student-2-uuid']);

    const items = await service.listByInvoice(SCHOOL_ID, INVOICE_A, ctx, { parentScoped: true });

    expect(items[0].applications).toBeUndefined();
    expect(items[0].familyId).toBeUndefined();
  });
});

describe('a payment that settled a previous balance and has no invoice of its own', () => {
  const STUDENT = '77777777-7777-4777-8777-777777777777';
  const SIBLING = '88888888-8888-4888-8888-888888888888';
  const previousBalanceOnly = (): PaymentEntity => ({
    ...multiPaymentEntity(),
    amount: 1000,
    studentAccountId: 'acct-1',
    studentId: STUDENT,
    applicationInvoiceIds: [],
    applications: [{ targetType: 'opening_balance', amount: 1000, studentId: STUDENT }],
  });
  const paymentRow = (p: PaymentEntity) => new Map<string, any>([[`PAYMENT#${SCHOOL_ID}#${PAYMENT_ID}`, p]]);

  it('detail names the student and what was paid, from the billing account', async () => {
    const rows = paymentRow(previousBalanceOnly());
    rows.set(`BILLING_ACCOUNT#${SCHOOL_ID}#${STUDENT}`, { studentId: STUDENT, studentName: 'Chandra Rai', openingBalanceAsOf: '2026-04-14' });
    const { service } = buildService(rows);

    const { payment, ownershipStudentIds } = await service.getWithOwnershipTargets(SCHOOL_ID, PAYMENT_ID, ctx);

    expect(payment).toMatchObject({
      studentId: STUDENT,
      studentName: 'Chandra Rai',
      invoiceNumber: null,
      targets: [{ kind: 'previous_balance', studentId: STUDENT, studentName: 'Chandra Rai', asOf: '2026-04-14', amount: 1000 }],
    });
    expect(ownershipStudentIds).toEqual([STUDENT]);
  });

  it('detail of siblings\' previous dues needs ownership of both students', async () => {
    const p = { ...previousBalanceOnly(), studentId: null, studentAccountId: null, applications: [
      { targetType: 'opening_balance' as const, amount: 400, studentId: STUDENT },
      { targetType: 'opening_balance' as const, amount: 600, studentId: SIBLING },
    ] };
    const { service } = buildService(paymentRow(p));

    const { payment, ownershipStudentIds } = await service.getWithOwnershipTargets(SCHOOL_ID, PAYMENT_ID, ctx);

    expect(ownershipStudentIds).toEqual([STUDENT, SIBLING]);
    expect(payment.studentId).toBeUndefined();
    expect(payment.targets?.map(t => t.studentId)).toEqual([STUDENT, SIBLING]);
  });

  it('refund is refused before anything is written, and says to void instead', async () => {
    const { service, dynamoDBClient } = buildService(paymentRow(previousBalanceOnly()));
    dynamoDBClient.updateItem = jest.fn();
    dynamoDBClient.transactWrite = jest.fn();

    await expect(
      service.refund(SCHOOL_ID, PAYMENT_ID, { amount: 1000, reason: 'x' } as any, ctx),
    ).rejects.toMatchObject({
      response: { code: 'PAYMENT_REFUND_PREVIOUS_BALANCE_UNSUPPORTED', message: expect.stringMatching(/Void it instead/) },
    });
    expect(dynamoDBClient.updateItem).not.toHaveBeenCalled();
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('a refund request is refused when it is made, not when it is later approved', async () => {
    const dynamoDBClient: any = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue(previousBalanceOnly()),
      putItemWithAudit: jest.fn(),
      getTableName: jest.fn().mockReturnValue('edforge-finance-test'),
    };
    const refunds = new RefundsService(
      Object.assign(dynamoDBClient, { queryGSI: dynamoDBClient.queryGSI ?? jest.fn().mockResolvedValue({ items: [], hasMore: false }) }),
      {} as any,
      {} as any,
    );

    await expect(
      refunds.create(SCHOOL_ID, { paymentId: PAYMENT_ID, invoiceId: INVOICE_A, amount: 100, reason: 'x' } as any, ctx),
    ).rejects.toMatchObject({ response: { code: 'PAYMENT_REFUND_PREVIOUS_BALANCE_UNSUPPORTED' } });
    expect(dynamoDBClient.putItemWithAudit).not.toHaveBeenCalled();
  });

  it('a parent must own the student whose previous balance was settled, invoice or not', async () => {
    const invoiceRows: Array<[string, any]> = [
      [`INVOICE#${SCHOOL_ID}#${INVOICE_A}`, invoiceEntity(INVOICE_A, 'student-1-uuid', 'Sunita Rai', 'INV-2083-0041')],
      [`INVOICE#${SCHOOL_ID}#${INVOICE_B}`, invoiceEntity(INVOICE_B, 'student-2-uuid', 'Bikash Rai', 'INV-2083-0042')],
    ];
    const family: PaymentEntity = {
      ...multiPaymentEntity(),
      applications: [
        ...multiPaymentEntity().applications!,
        { targetType: 'opening_balance', amount: 300, studentId: SIBLING },
      ],
    };
    const mixed = buildService(new Map([...paymentRow(family), ...invoiceRows]));
    const only = buildService(paymentRow({ ...previousBalanceOnly(), studentId: null }));

    expect((await mixed.service.getWithOwnershipTargets(SCHOOL_ID, PAYMENT_ID, ctx)).ownershipStudentIds).toEqual([
      'student-1-uuid',
      'student-2-uuid',
      SIBLING,
    ]);
    expect((await only.service.getWithOwnershipTargets(SCHOOL_ID, PAYMENT_ID, ctx)).ownershipStudentIds).toEqual([STUDENT]);
  });

  it('CSV export names it a previous balance rather than "multiple (0)"', async () => {
    const family: PaymentEntity = {
      ...multiPaymentEntity(),
      paymentId: 'family-pay',
      applications: [...multiPaymentEntity().applications!, { targetType: 'opening_balance', amount: 300, studentId: SIBLING }],
    };
    const { service } = buildService(new Map(), [previousBalanceOnly(), family]);

    const csv: string[] = [];
    for await (const row of service.streamPaymentsCsvRows(SCHOOL_ID, ctx)) csv.push(row);

    expect(csv.join('')).toContain(',Previous dues,');
    // The family row's invoices are missing here: the cell falls back to what the row records.
    expect(csv.join('')).toContain(',2 invoices + Previous dues,');
    expect(csv.join('')).not.toContain('0 invoices');
  });
});
