/**
 * #1484 — a fee-line discount given while a payment is taken, in the
 * payment's one transaction. Uses the real invoice and ledger builders so
 * the written figures are the ones under test; DynamoDB is captured.
 */
import { Logger } from '@nestjs/common';
import { PaymentsService, manualPaymentRequestHash } from './payments.service';
import { InvoicesService } from '../invoices/invoices.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import type { InvoiceEntity, InvoiceLineItemData } from '../common/entities/invoice.entity';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';
import type { PaymentEntity } from '../common/entities/payment.entity';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { planCounterDiscount } from '../invoices/counter-discount';
import { paymentResponseSchema, recordManualPaymentSchema } from '@aibrains/shared-types';

const TENANT = 'tenant-1';
const SCHOOL = '44444444-4444-4444-8444-444444444444';
const INV_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INV_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const STUDENT = '11111111-1111-4111-8111-111111111111';
const KEY = '99999999-9999-4999-8999-999999999999';
const ACCOUNT = '22222222-2222-4222-8222-222222222222';

const admin = { tenantId: TENANT, userId: 'principal-1', jwtToken: 'jwt', role: 'TenantAdmin', schoolId: SCHOOL } as any;

function line(id: string, amount: number, over: Partial<InvoiceLineItemData> = {}): InvoiceLineItemData {
  const taxRate = over.taxRate ?? 0;
  const taxAmount = Math.round(amount * taxRate) / 100;
  return { id, feeStructureId: `fs-${id}`, description: `Fee ${id}`, amount, quantity: 1, discount: 0, taxRate, taxAmount, total: amount + taxAmount, ...over } as InvoiceLineItemData;
}

function makeInvoice(invoiceId: string, lines: InvoiceLineItemData[], over: Partial<InvoiceEntity> = {}): InvoiceEntity {
  const grandTotal = lines.reduce((s, l) => s + l.total, 0);
  return {
    tenantId: TENANT,
    entityKey: EntityKeyBuilder.invoice(SCHOOL, invoiceId),
    entityType: 'INVOICE',
    invoiceId,
    invoiceNumber: `INV-${invoiceId.slice(0, 4)}`,
    studentAccountId: ACCOUNT,
    studentId: STUDENT,
    studentName: 'Asha',
    schoolId: SCHOOL,
    lineItems: lines,
    subtotal: lines.reduce((s, l) => s + l.amount, 0),
    discountTotal: 0,
    taxTotal: lines.reduce((s, l) => s + l.taxAmount, 0),
    grandTotal,
    amountPaid: 0,
    amountDue: grandTotal,
    currency: 'NPR',
    dueDate: '2026-12-01',
    status: 'issued',
    version: 3,
    ...over,
  } as InvoiceEntity;
}

function makeAccount(): BillingAccountEntity {
  return {
    tenantId: TENANT,
    entityKey: EntityKeyBuilder.billingAccount(SCHOOL, STUDENT),
    entityType: 'BILLING_ACCOUNT',
    accountId: ACCOUNT,
    schoolId: SCHOOL,
    studentId: STUDENT,
    studentName: 'Asha',
    balance: 3000,
    totalPaid: 0,
    openingBalance: 500,
    openingBalanceSettled: 0,
    version: 7,
  } as BillingAccountEntity;
}

function build(invoices: InvoiceEntity[], extra: { payment?: PaymentEntity; schoolRoles?: string[]; linked?: string[] } = {}) {
  const byId = new Map(invoices.map(i => [i.invoiceId, i]));
  const account = makeAccount();
  const dynamoDBClient: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'finance',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
      if (key === account.entityKey) return account;
      if (extra.payment && key === extra.payment.entityKey) return extra.payment;
      return null;
    }),
    batchGetItems: jest.fn(async (_c: unknown, keys: { entityKey: string }[]) =>
      keys.map(k => [...byId.values()].find(i => i.entityKey === k.entityKey)).filter(Boolean)),
    transactWrite: jest.fn().mockResolvedValue(undefined),
  };
  const invoicesService = Object.create(InvoicesService.prototype) as InvoicesService;
  Object.assign(invoicesService, {
    dynamoDBClient,
    getEntity: jest.fn(async (_s: string, id: string) => {
      const inv = byId.get(id);
      if (!inv) throw new Error(`no invoice ${id}`);
      return inv;
    }),
  });
  const studentAccountsService = Object.create(StudentAccountsService.prototype) as StudentAccountsService;
  Object.assign(studentAccountsService, { dynamoDBClient, ledgerDate: async () => '2026-11-21' });
  const identity: any = {
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    getSchoolRoles: jest.fn().mockResolvedValue(extra.schoolRoles ?? []),
    getLinkedStudentIds: jest.fn().mockResolvedValue(extra.linked ?? []),
  };
  const service = new PaymentsService(
    dynamoDBClient,
    { publishPaymentCompleted: jest.fn().mockResolvedValue(undefined), publishRefundProcessed: jest.fn().mockResolvedValue(undefined), publishInvoiceStatusChanged: jest.fn().mockResolvedValue(undefined) } as any,
    { nextReceiptNumber: jest.fn().mockResolvedValue('RCP-1') } as any,
    invoicesService,
    studentAccountsService,
    {} as any,
    {} as any,
    identity,
    {} as any,
  );
  const items = (): any[] => dynamoDBClient.transactWrite.mock.calls[0][1];
  return { service, dynamoDBClient, items, account };
}

const update = (items: any[], entityKey: string) => items.find(i => i.Update?.Key?.entityKey === entityKey)?.Update;
const ledgerRows = (items: any[]) => items.filter(i => i.Put?.Item?.entityType === 'LEDGER_ENTRY').map(i => i.Put.Item);
const audits = (items: any[]) => items.filter(i => i.Put?.Item?.entityType === 'FINANCE_AUDIT').map(i => i.Put.Item);

async function rejection(p: Promise<unknown>): Promise<{ status: number; code?: string; params?: any }> {
  try {
    await p;
  } catch (err: any) {
    return { status: err.getStatus?.(), ...(err.getResponse?.() ?? {}) };
  }
  throw new Error('expected a refusal');
}

const parse = (body: unknown) => recordManualPaymentSchema.parse(body);

beforeEach(() => {
  process.env.FINANCE_COUNTER_DISCOUNTS_ENABLED = 'true';
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  delete process.env.FINANCE_COUNTER_DISCOUNTS_ENABLED;
  jest.restoreAllMocks();
});

describe('request contract', () => {
  const base = { gateway: 'cash', amount: 900, idempotencyKey: KEY, invoiceId: INV_A };

  it('needs a reason with discounts, and a key', () => {
    expect(() => parse({ ...base, discounts: [{ lineItemId: 'l1', amount: 100 }] })).toThrow(/discountReason is required/);
    expect(() => parse({ ...base, idempotencyKey: undefined, discounts: [{ lineItemId: 'l1', amount: 100 }], discountReason: 'Sibling' }))
      .toThrow(/idempotencyKey is required/);
  });

  it('refuses a line named twice, and an invoice entry at 0 without discounts', () => {
    expect(() => parse({ ...base, discounts: [{ lineItemId: 'l1', amount: 1 }, { lineItemId: 'l1', amount: 2 }], discountReason: 'Sib' }))
      .toThrow(/each fee line once/);
    expect(() => parse({ gateway: 'cash', amount: 100, idempotencyKey: KEY, applications: [
      { invoiceId: INV_A, amount: 0 }, { invoiceId: INV_B, amount: 100 },
    ] })).toThrow(/pay 0 only when it carries discounts/);
  });

  it('refuses discounts on a previous-balance entry and top-level discounts with applications', () => {
    expect(() => parse({ gateway: 'cash', amount: 100, idempotencyKey: KEY, applications: [
      { targetType: 'opening_balance', studentId: STUDENT, amount: 100, discounts: [{ lineItemId: 'l1', amount: 1 }], discountReason: 'Sib' },
    ] })).toThrow();
    expect(() => parse({ gateway: 'cash', amount: 100, idempotencyKey: KEY, discounts: [{ lineItemId: 'l1', amount: 1 }], discountReason: 'Sib',
      applications: [{ invoiceId: INV_A, amount: 50 }, { invoiceId: INV_B, amount: 50 }] })).toThrow(/invoice entry they belong to/);
  });

  it('keeps the hash of a request without discounts unchanged', () => {
    const plain = parse(base);
    expect(manualPaymentRequestHash(plain)).toBe(manualPaymentRequestHash({ ...plain, discounts: undefined, discountReason: undefined }));
    const withDiscount = parse({ ...base, discounts: [{ lineItemId: 'l1', amount: 100 }], discountReason: 'Sibling' });
    expect(manualPaymentRequestHash(withDiscount)).not.toBe(manualPaymentRequestHash(plain));
    const otherDiscount = parse({ ...base, discounts: [{ lineItemId: 'l1', amount: 101 }], discountReason: 'Sibling' });
    expect(manualPaymentRequestHash(otherDiscount)).not.toBe(manualPaymentRequestHash(withDiscount));
  });
});

describe('single invoice', () => {
  const dto = () => parse({
    invoiceId: INV_A, amount: 1900, gateway: 'cash', idempotencyKey: KEY,
    discounts: [{ lineItemId: 'l1', amount: 500 }], discountReason: 'Sibling concession',
  });

  it('discounts the line and applies the money in one invoice Update, with its ledger, audit and sentinel', async () => {
    const inv = makeInvoice(INV_A, [line('l1', 1500), line('l2', 900)]);
    const { service, items, account } = build([inv]);

    const result = await service.recordManualPayment(SCHOOL, dto(), admin);

    const written = items();
    expect(written.filter(i => i.Update?.Key?.entityKey === inv.entityKey)).toHaveLength(1);
    const invoiceUpdate = update(written, inv.entityKey);
    expect(invoiceUpdate.ConditionExpression).toBe('#v = :currentVersion AND #status IN (:issued, :partially_paid, :overdue)');
    expect(invoiceUpdate.ExpressionAttributeValues).toMatchObject({
      ':gt': 1900, ':dt': 500, ':amountPaid': 1900, ':amountDue': 0, ':newStatus': 'paid',
    });
    expect(invoiceUpdate.ExpressionAttributeValues[':li'][0]).toMatchObject({ id: 'l1', discount: 500, total: 1000, discountReason: 'Sibling concession' });
    expect(invoiceUpdate.ExpressionAttributeValues[':cd'][0]).toMatchObject({ lineItemId: 'l1', discount: 500, total: -500, grantedBy: 'principal-1', paymentId: result.id });

    const rows = ledgerRows(written);
    expect(rows.map(r => [r.entryType, r.debit, r.credit])).toEqual([['discount', -500, 0], ['payment', 0, 1900]]);
    expect(rows[0]).toMatchObject({ referenceId: result.id, metadata: { invoiceId: INV_A, reason: 'Sibling concession' } });
    expect(update(written, account.entityKey).ExpressionAttributeValues).toMatchObject({ ':newBalance': 600, ':newTotalPaid': 1900 });

    expect(audits(written).map(a => a.action)).toEqual(['payment.recorded', 'invoice.discounted_at_payment']);
    expect(audits(written)[1].after.invoices[0]).toMatchObject({ before: { grandTotal: 2400, amountDue: 2400 }, after: { grandTotal: 1900, amountDue: 0 } });
    expect(written[written.length - 1].Put.Item.entityType).toBe('PAYMENT_IDEMPOTENCY');

    expect(result.discounts).toEqual([{ invoiceId: INV_A, studentId: STUDENT, lineItemId: 'l1', description: 'Fee l1', amount: 500, reduction: 500, reason: 'Sibling concession' }]);
    expect(result.invoiceAmountDue).toBe(0);
    expect(() => paymentResponseSchema.parse(result)).not.toThrow();
  });

  it('pays what is left after the discount, and the rest goes to the previous balance', async () => {
    const inv = makeInvoice(INV_A, [line('l1', 1500), line('l2', 900)]);
    const { service, items } = build([inv]);
    await service.recordManualPayment(SCHOOL, parse({ ...dto(), amount: 2300 }), admin);
    expect(ledgerRows(items()).map(r => [r.entryType, r.debit, r.credit])).toEqual([
      ['discount', -500, 0], ['payment', 0, 1900], ['payment', 0, 400],
    ]);
  });

  it('refuses when the switch is off, for a non-approver, and an ineligible line', async () => {
    const inv = makeInvoice(INV_A, [line('l1', 1500), line('l2', 900, { isCustom: true })]);
    delete process.env.FINANCE_COUNTER_DISCOUNTS_ENABLED;
    expect(await rejection(build([inv]).service.recordManualPayment(SCHOOL, dto(), admin))).toMatchObject({ status: 404, code: 'COUNTER_DISCOUNTS_DISABLED' });

    process.env.FINANCE_COUNTER_DISCOUNTS_ENABLED = 'true';
    const accountant = { ...admin, role: 'SchoolStaff', userId: 'acct-1' };
    expect(await rejection(build([inv], { schoolRoles: ['Accountant'] }).service.recordManualPayment(SCHOOL, dto(), accountant)))
      .toMatchObject({ status: 403, code: 'APPROVER_REQUIRED' });

    const custom = parse({ ...dto(), discounts: [{ lineItemId: 'l2', amount: 100 }] });
    expect(await rejection(build([inv]).service.recordManualPayment(SCHOOL, custom, admin)))
      .toMatchObject({ status: 400, code: 'DISCOUNT_LINE_NOT_ELIGIBLE', params: { lineItemId: 'l2' } });
  });

  it('refuses money above what is due after the discount when there is no previous balance to take it', async () => {
    const inv = makeInvoice(INV_A, [line('l1', 1500), line('l2', 900)]);
    const { service, account } = build([inv]);
    account.openingBalance = 0;
    expect(await rejection(service.recordManualPayment(SCHOOL, parse({ ...dto(), amount: 2000 }), admin)))
      .toMatchObject({ status: 400, code: 'PAYMENT_EXCEEDS_ALLOCATABLE', params: { invoiceDue: 1900 } });
  });

  it('refuses a discount that clears the invoice on the single-invoice body', async () => {
    const inv = makeInvoice(INV_A, [line('l1', 1500)]);
    const { service, dynamoDBClient } = build([inv]);
    expect(await rejection(service.recordManualPayment(SCHOOL, parse({
      invoiceId: INV_A, amount: 100, gateway: 'cash', idempotencyKey: KEY,
      discounts: [{ lineItemId: 'l1', amount: 1500 }], discountReason: 'Full waiver',
    }), admin))).toMatchObject({ status: 400, code: 'INVALID_PAYMENT_APPLICATIONS', params: { invoiceId: INV_A } });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('writes a payment without discounts exactly as before', async () => {
    const inv = makeInvoice(INV_A, [line('l1', 1500), line('l2', 900)]);
    const { service, items } = build([inv]);
    await service.recordManualPayment(SCHOOL, parse({ invoiceId: INV_A, amount: 1000, gateway: 'cash' }), admin);
    const invoiceUpdate = update(items(), inv.entityKey);
    expect(invoiceUpdate.UpdateExpression).toBe(
      'SET amountPaid = :amountPaid, amountDue = :amountDue, #status = :newStatus, updatedAt = :now, gsi1sk = :gsi1sk, #v = #v + :one, statusHistory = list_append(if_not_exists(statusHistory, :emptyList), :historyEntry)',
    );
    expect(invoiceUpdate.ExpressionAttributeNames).toEqual({ '#status': 'status', '#v': 'version' });
    expect(audits(items()).map(a => a.action)).toEqual(['payment.recorded']);
  });
});

describe('several invoices', () => {
  it('clears a 0-money invoice by its discount, with no money application for it', async () => {
    const a = makeInvoice(INV_A, [line('a1', 900)], { status: 'overdue' });
    const b = makeInvoice(INV_B, [line('b1', 1000), line('b2', 600)]);
    const { service, items } = build([a, b]);

    const result = await service.recordManualPayment(SCHOOL, parse({
      amount: 1000, gateway: 'cheque', idempotencyKey: KEY,
      applications: [
        { invoiceId: INV_A, amount: 0, discounts: [{ lineItemId: 'a1', amount: 900 }], discountReason: 'Fee for a service not used' },
        { invoiceId: INV_B, amount: 1000, discounts: [{ lineItemId: 'b2', amount: 600 }], discountReason: 'Sibling concession' },
      ],
    }), admin);

    const written = items();
    expect(update(written, a.entityKey).ExpressionAttributeValues).toMatchObject({ ':amountPaid': 0, ':amountDue': 0, ':newStatus': 'paid', ':gt': 0 });
    expect(update(written, b.entityKey).ExpressionAttributeValues).toMatchObject({ ':amountPaid': 1000, ':amountDue': 0, ':newStatus': 'paid', ':gt': 1000 });
    expect(ledgerRows(written).map(r => [r.entryType, r.debit, r.credit])).toEqual([
      ['discount', -600, 0], ['discount', -900, 0], ['payment', 0, 1000],
    ]);
    expect(audits(written).filter(x => x.action === 'invoice.discounted_at_payment')).toHaveLength(1);
    expect(result.applications).toEqual([{ targetType: 'invoice', invoiceId: INV_B, amount: 1000 }]);
    expect(result.invoiceId).toBe(INV_B);
    expect(result.discounts?.map(d => d.invoiceId)).toEqual([INV_B, INV_A]);
    expect(() => paymentResponseSchema.parse(result)).not.toThrow();
    const stored = written[0].Put.Item;
    expect(stored.discountInvoiceIds).toEqual([INV_A]);
    expect(stored.discounts.map((d: any) => d.studentId)).toEqual([STUDENT, STUDENT]);
  });

  it('keeps an overdue invoice overdue when its discount alone does not clear it', async () => {
    const a = makeInvoice(INV_A, [line('a1', 900), line('a2', 100)], { status: 'overdue' });
    const b = makeInvoice(INV_B, [line('b1', 1000)]);
    const { service, items } = build([a, b]);
    await service.recordManualPayment(SCHOOL, parse({
      amount: 1000, gateway: 'cash', idempotencyKey: KEY,
      applications: [
        { invoiceId: INV_A, amount: 0, discounts: [{ lineItemId: 'a1', amount: 400 }], discountReason: 'Hardship' },
        { invoiceId: INV_B, amount: 1000 },
      ],
    }), admin);
    const values = update(items(), a.entityKey).ExpressionAttributeValues;
    expect(values).toMatchObject({ ':newStatus': 'overdue', ':amountDue': 600 });
    expect(values[':historyEntry']).toBeUndefined();
  });

  it('checks each allocation against what is due after its discount', async () => {
    const a = makeInvoice(INV_A, [line('a1', 900)]);
    const b = makeInvoice(INV_B, [line('b1', 1000)]);
    const { service } = build([a, b]);
    expect(await rejection(service.recordManualPayment(SCHOOL, parse({
      amount: 1000, gateway: 'cash', idempotencyKey: KEY,
      applications: [
        { invoiceId: INV_A, amount: 500, discounts: [{ lineItemId: 'a1', amount: 500 }], discountReason: 'Hardship' },
        { invoiceId: INV_B, amount: 500 },
      ],
    }), admin))).toMatchObject({ status: 409, code: 'PAYMENT_APPLICATION_EXCEEDS_DUE', params: { amountDue: 400 } });
  });
});

describe('guardian view', () => {
  const SIBLING = '33333333-3333-4333-8333-333333333333';
  const row = {
    paymentId: 'pay-1', invoiceId: INV_B, studentId: STUDENT, studentAccountId: ACCOUNT, schoolId: SCHOOL, amount: 1000,
    currency: 'NPR', gateway: 'cash', status: 'completed', receiptNumber: 'RCP-1', metadata: {}, refunds: [],
    applications: [{ targetType: 'invoice', invoiceId: INV_B, amount: 1000 }],
    discounts: [
      { invoiceId: INV_B, studentId: STUDENT, lineItemId: 'b1', description: 'Tuition', amount: 100, reduction: 100, reason: 'Sibling' },
      { invoiceId: INV_A, studentId: SIBLING, lineItemId: 'a1', description: 'Lab', amount: 50, reduction: 50, reason: 'Hardship' },
    ],
    createdAt: '', updatedAt: '',
  } as unknown as PaymentEntity;
  const targets = [[{ kind: 'invoice', invoiceId: INV_B, invoiceNumber: 'INV-B', studentId: STUDENT, studentName: 'Asha', amount: 1000 }]];

  it("hides a sibling's discount from a guardian linked to one student only", async () => {
    const { service } = build([], { linked: [STUDENT] });
    const [dto] = await (service as any).mapWithMultiTargetRedaction(SCHOOL, [row], targets, admin);
    expect(dto.discounts).toEqual([expect.objectContaining({ invoiceId: INV_B })]);
  });

  it('shows every discount to a guardian linked to both', async () => {
    const { service } = build([], { linked: [STUDENT, SIBLING] });
    const [dto] = await (service as any).mapWithMultiTargetRedaction(SCHOOL, [row], targets, admin);
    expect(dto.discounts).toHaveLength(2);
  });
});

describe('void', () => {
  function discountedState() {
    const before = makeInvoice(INV_A, [line('l1', 1500, { taxRate: 13, taxType: 'vat' }), line('l2', 900)], {
      taxSummary: [{ taxType: 'vat', taxableAmount: 1500, taxRate: 13, taxAmount: 195 }, { taxType: 'none', taxableAmount: 900, taxRate: 0, taxAmount: 0 }],
    });
    const plan = planCounterDiscount(before, [{ lineItemId: 'l1', amount: 500 }], 'Sibling', { paymentId: 'pay-1', userId: 'principal-1', at: 'now' });
    const paid = 1000;
    const after = {
      ...before, ...plan, invoiceId: INV_A, counterDiscounts: plan.entries, amountPaid: paid,
      amountDue: plan.grandTotal - paid, status: 'partially_paid', version: 4,
    } as InvoiceEntity;
    const payment = {
      tenantId: TENANT, entityKey: EntityKeyBuilder.payment(SCHOOL, 'pay-1'), entityType: 'PAYMENT', paymentId: 'pay-1',
      invoiceId: INV_A, studentId: STUDENT, studentAccountId: ACCOUNT, schoolId: SCHOOL, amount: paid, currency: 'NPR',
      gateway: 'cash', status: 'completed', receiptNumber: 'RCP-1', metadata: {}, refunds: [], version: 1,
      applications: [{ targetType: 'invoice', invoiceId: INV_A, amount: paid }],
      discounts: plan.paymentDiscounts,
    } as unknown as PaymentEntity;
    return { before, after, payment, plan };
  }

  it('puts the invoice back as it was before the payment, in the void transaction', async () => {
    const { before, after, payment, plan } = discountedState();
    const { service, items, account } = build([after], { payment });
    await service.voidPayment(SCHOOL, 'pay-1', 'Cheque bounced', admin);

    const values = update(items(), after.entityKey).ExpressionAttributeValues;
    expect(values[':li']).toEqual(before.lineItems);
    expect(values).toMatchObject({ ':gt': before.grandTotal, ':dt': 0, ':tt': 195, ':cd': [], ':amountPaid': 0, ':amountDue': before.grandTotal, ':newStatus': 'issued' });
    expect(values[':ts']).toEqual(before.taxSummary);
    expect(ledgerRows(items()).map(r => [r.entryType, r.debit, r.credit])).toEqual([['discount', plan.reduction, 0], ['adjustment', 0, -1000]]);
    expect(update(items(), account.entityKey).ExpressionAttributeValues[':newBalance']).toBe(3000 + plan.reduction + 1000);
    expect(audits(items())[0].after.discountsRestored).toEqual([{ invoiceId: INV_A, restored: plan.reduction }]);
  });

  it('after a later payment on the same invoice, a void takes back only its own money and discount', async () => {
    const { after, payment, plan } = discountedState();
    const later = { ...after, amountPaid: 1500, amountDue: after.amountDue - 500, version: 5 } as InvoiceEntity;
    const { service, items } = build([later], { payment });
    await service.voidPayment(SCHOOL, 'pay-1', 'Cheque bounced', admin);
    const values = update(items(), later.entityKey).ExpressionAttributeValues;
    expect(values).toMatchObject({ ':amountPaid': 500, ':gt': plan.grandTotal + plan.reduction, ':cd': [] });
    expect(values[':amountDue']).toBe(plan.grandTotal + plan.reduction - 500);
    expect(values[':newStatus']).toBe('partially_paid');
  });

  it('gives a discount-only overdue invoice its overdue status back', async () => {
    const before = makeInvoice(INV_A, [line('a1', 900), line('a2', 100)], { status: 'overdue' });
    const plan = planCounterDiscount(before, [{ lineItemId: 'a1', amount: 400 }], 'Hardship', { paymentId: 'pay-1', userId: 'principal-1', at: 'now' });
    const discounted = { ...before, ...plan, invoiceId: INV_A, counterDiscounts: plan.entries, amountDue: 600, version: 4 } as InvoiceEntity;
    const paidInvoice = makeInvoice(INV_B, [line('b1', 1000)], { amountPaid: 1000, amountDue: 0, status: 'paid' });
    const payment = {
      tenantId: TENANT, entityKey: EntityKeyBuilder.payment(SCHOOL, 'pay-1'), entityType: 'PAYMENT', paymentId: 'pay-1',
      invoiceId: INV_B, studentId: STUDENT, studentAccountId: ACCOUNT, schoolId: SCHOOL, amount: 1000, currency: 'NPR',
      gateway: 'cash', status: 'completed', receiptNumber: 'RCP-1', metadata: {}, refunds: [], version: 1,
      applications: [{ targetType: 'invoice', invoiceId: INV_B, amount: 1000 }],
      discounts: plan.paymentDiscounts, discountInvoiceIds: [INV_A],
    } as unknown as PaymentEntity;
    const { service, items } = build([discounted, paidInvoice], { payment });
    await service.voidPayment(SCHOOL, 'pay-1', 'Wrong family', admin);
    expect(update(items(), discounted.entityKey).ExpressionAttributeValues).toMatchObject({
      ':newStatus': 'overdue', ':amountDue': 1000, ':gt': 1000, ':amountPaid': 0,
    });
  });

  it('leaves a cancelled invoice closed: money back only, no discount re-raised', async () => {
    const { after, payment } = discountedState();
    const cancelled = { ...after, status: 'cancelled' } as InvoiceEntity;
    const { service, items } = build([cancelled], { payment });
    await service.voidPayment(SCHOOL, 'pay-1', 'Mistake', admin);
    const u = update(items(), cancelled.entityKey);
    expect(u.UpdateExpression).toBe('SET amountPaid = :amountPaid, updatedAt = :now, #v = #v + :one');
    expect(ledgerRows(items()).some(r => r.entryType === 'discount')).toBe(false);
  });

  it('a refund returns money only and keeps the discount', async () => {
    const { after, payment } = discountedState();
    const { service, items } = build([after], { payment });
    await service.refund(SCHOOL, 'pay-1', { amount: 300, reason: 'Overpaid', idempotencyKey: KEY } as any, admin);
    const u = update(items(), after.entityKey);
    expect(u.UpdateExpression).not.toContain('#li');
    expect(ledgerRows(items()).some(r => r.entryType === 'discount')).toBe(false);
  });
});

// Finance switches refuse when the flag store has never been read; these specs run on an empty, known store.
const savedFinanceFlags = process.env.CORE_FLAGS_JSON;
beforeAll(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); });
afterAll(() => { if (savedFinanceFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedFinanceFlags; });
