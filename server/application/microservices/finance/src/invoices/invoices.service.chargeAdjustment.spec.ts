/**
 * FIN-5.5 — a charge adjustment lowers an issued charge in one transaction:
 * the invoice, a ledger `adjustment` with a negative debit, the account and
 * the audit row, with an idempotency sentinel last. The real ledger builder
 * is used so a credit (which would raise `totalPaid`) fails these tests.
 */

import { createChargeAdjustmentSchema } from '@aibrains/shared-types';
import { InvoicesService } from './invoices.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import type { BillingAccountEntity } from '../common/entities/billing-account.entity';

const SCHOOL = 'school-1';
const INVOICE_KEY = `INVOICE#${SCHOOL}#inv-1`;
const ACCOUNT_KEY = `BILLING_ACCOUNT#${SCHOOL}#stu-1`;
const KEY = '3f1d0a34-9f47-4a3b-8b3c-2f4f4d1c9e01';
const ctx = { tenantId: 'tenant-1', userId: 'op-1', jwtToken: 'jwt', role: 'Accountant' } as any;

function invoice(overrides: Partial<InvoiceEntity> = {}): InvoiceEntity {
  return {
    tenantId: 'tenant-1',
    entityKey: INVOICE_KEY,
    entityType: 'INVOICE',
    invoiceId: 'inv-1',
    invoiceNumber: 'INV-1',
    studentAccountId: 'acct-1',
    studentId: 'stu-1',
    studentName: 'S',
    schoolId: SCHOOL,
    schoolName: 'School',
    academicYear: '2083',
    lineItems: [],
    subtotal: 4000,
    taxTotal: 0,
    discountTotal: 0,
    grandTotal: 4000,
    amountPaid: 1000,
    amountDue: 3000,
    currency: 'NPR',
    dueDate: '2026-12-15',
    issuedDate: '2026-11-01',
    status: 'partially_paid',
    version: 3,
    createdAt: '2026-11-01T00:00:00Z',
    createdBy: 'op-1',
    updatedAt: '2026-11-01T00:00:00Z',
    updatedBy: 'op-1',
    ...overrides,
  } as InvoiceEntity;
}

function account(): BillingAccountEntity {
  return {
    tenantId: 'tenant-1',
    entityKey: ACCOUNT_KEY,
    entityType: 'BILLING_ACCOUNT',
    accountId: 'acct-1',
    studentId: 'stu-1',
    schoolId: SCHOOL,
    balance: 3000,
    totalPaid: 1000,
    version: 7,
  } as BillingAccountEntity;
}

function makeService(
  inv: InvoiceEntity | null = invoice(),
  acct: BillingAccountEntity | null = account(),
  roles: string[] = ['Principal'],
) {
  const store = new Map<string, unknown>();
  if (inv) store.set(INVOICE_KEY, inv);
  if (acct) store.set(ACCOUNT_KEY, acct);
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('t'),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => store.get(key) ?? null),
    transactWrite: jest.fn().mockResolvedValue(undefined),
  };
  const events = { publishInvoiceStatusChanged: jest.fn().mockResolvedValue(undefined) };
  const accounts = new StudentAccountsService(dynamoDBClient as any, { getTenantTimezone: jest.fn().mockResolvedValue(null) } as any);
  const identity = { getSchoolRoles: jest.fn().mockResolvedValue(roles) };
  const service = new InvoicesService(
    dynamoDBClient as any, events as any, identity as any, {} as any, {} as any, {} as any, accounts, {} as any,
  );
  return { service, dynamoDBClient, events, store, identity };
}

const items = (ddb: { transactWrite: jest.Mock }) => ddb.transactWrite.mock.calls.at(-1)![1] as any[];
const dto = (amount: number, extra: Record<string, unknown> = {}) =>
  ({ amount, reason: 'Stationery kit price reduced', idempotencyKey: KEY, ...extra }) as any;

describe('createChargeAdjustmentSchema', () => {
  it('needs a positive whole-paisa amount, a reason and a uuid key', () => {
    expect(createChargeAdjustmentSchema.safeParse(dto(1000)).success).toBe(true);
    expect(createChargeAdjustmentSchema.safeParse(dto(0)).success).toBe(false);
    expect(createChargeAdjustmentSchema.safeParse(dto(10.005)).success).toBe(false);
    expect(createChargeAdjustmentSchema.safeParse(dto(10, { reason: '  ' })).success).toBe(false);
    expect(createChargeAdjustmentSchema.safeParse(dto(10, { idempotencyKey: undefined })).success).toBe(false);
  });
});

describe('InvoicesService.adjustCharge (FIN-5.5)', () => {
  const flag = process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
  beforeEach(() => { process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED = 'true'; });
  afterAll(() => {
    if (flag === undefined) delete process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
    else process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED = flag;
  });

  it('is off unless the flag is "true", and writes nothing', async () => {
    delete process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
    const { service, dynamoDBClient } = makeService();
    await expect(service.adjustCharge(SCHOOL, 'inv-1', dto(1000), ctx)).rejects.toMatchObject({
      status: 404,
      response: { code: 'CHARGE_ADJUSTMENTS_DISABLED' },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it.each([['Accountant'], ['VicePrincipal']])('%s is refused with 403 APPROVER_REQUIRED before any read', async (role) => {
    const { service, dynamoDBClient } = makeService(invoice(), account(), [role]);
    await expect(service.adjustCharge(SCHOOL, 'inv-1', dto(1000), ctx)).rejects.toMatchObject({
      status: 403,
      response: { code: 'APPROVER_REQUIRED', params: { action: 'charge_adjustment' } },
    });
    expect(dynamoDBClient.getItem).not.toHaveBeenCalled();
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('a TenantAdmin needs no school role', async () => {
    const { service, identity, dynamoDBClient } = makeService(invoice(), account(), []);
    await service.adjustCharge(SCHOOL, 'inv-1', dto(1000), { ...ctx, role: 'TenantAdmin' });
    expect(identity.getSchoolRoles).not.toHaveBeenCalled();
    expect(dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);
  });

  it('4,000 invoice, 1,000 paid, adjust 1,000 → due 2,000; balance −1,000; totalPaid unchanged', async () => {
    const { service, dynamoDBClient } = makeService();

    const out = await service.adjustCharge(SCHOOL, 'inv-1', dto(1000), ctx);

    expect(out).toMatchObject({ amountPaid: 1000, amountCredited: 1000, amountDue: 2000, status: 'partially_paid' });
    expect(out.adjustments).toEqual([
      expect.objectContaining({ amount: 1000, reason: 'Stationery kit price reduced', source: 'charge_adjustment', createdBy: 'op-1' }),
    ]);

    const tx = items(dynamoDBClient);
    expect(tx).toHaveLength(5);
    const [inv, ledger, acct, audit, sentinel] = tx;

    expect(inv.Update.ConditionExpression).toBe('#v = :currentVersion AND #status = :expectedStatus');
    expect(inv.Update.ExpressionAttributeValues).toMatchObject({
      ':amountCredited': 1000, ':amountDue': 2000, ':amountPaid': 1000, ':currentVersion': 3, ':expectedStatus': 'partially_paid',
    });
    expect(inv.Update.UpdateExpression).not.toContain('statusHistory');

    expect(ledger.Put.Item).toMatchObject({ entryType: 'adjustment', referenceId: 'inv-1', debit: -1000, credit: 0, balance: 2000 });
    expect(acct.Update.ExpressionAttributeValues).toMatchObject({ ':newBalance': 2000, ':newTotalPaid': 1000, ':currentVersion': 7 });
    expect(acct.Update.UpdateExpression).not.toContain('lastPaymentDate');

    expect(audit.Put.Item).toMatchObject({
      action: 'invoice.charge_adjusted',
      subjectId: 'inv-1',
      amount: 1000,
      reason: 'Stationery kit price reduced',
      before: { amountDue: 3000, amountCredited: 0 },
      after: { amountDue: 2000, amountCredited: 1000 },
    });
    expect(sentinel.Put).toMatchObject({
      ConditionExpression: 'attribute_not_exists(entityKey)',
      Item: { entityKey: `ADJUSTMENT_IDEMPOTENCY#${SCHOOL}#${KEY}`, invoiceId: 'inv-1' },
    });
  });

  it('lowering the whole remainder settles the invoice as paid, with the reason in its history', async () => {
    const { service, dynamoDBClient, events } = makeService();

    const out = await service.adjustCharge(SCHOOL, 'inv-1', dto(3000), ctx);

    expect(out).toMatchObject({ amountDue: 0, status: 'paid' });
    const inv = items(dynamoDBClient)[0].Update;
    expect(inv.ExpressionAttributeValues[':historyEntry'][0]).toMatchObject({
      from: 'partially_paid', to: 'paid', reason: 'Stationery kit price reduced',
    });
    expect(events.publishInvoiceStatusChanged).toHaveBeenCalledWith('tenant-1', SCHOOL, 'inv-1', 'partially_paid', 'paid');
  });

  it('an overdue invoice still owing stays overdue', async () => {
    const { service } = makeService(invoice({ status: 'overdue' }));
    expect(await service.adjustCharge(SCHOOL, 'inv-1', dto(500), ctx)).toMatchObject({ status: 'overdue', amountDue: 2500 });
  });

  it('a second adjustment adds to the first', async () => {
    const { service, dynamoDBClient } = makeService(invoice({ amountCredited: 1000, amountDue: 2000 }));
    await service.adjustCharge(SCHOOL, 'inv-1', dto(500), ctx);
    expect(items(dynamoDBClient)[0].Update.ExpressionAttributeValues).toMatchObject({ ':amountCredited': 1500, ':amountDue': 1500 });
  });

  it('refuses more than is due', async () => {
    const { service, dynamoDBClient } = makeService();
    await expect(service.adjustCharge(SCHOOL, 'inv-1', dto(3000.01), ctx)).rejects.toMatchObject({
      response: { code: 'ADJUSTMENT_EXCEEDS_AMOUNT_DUE' },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it.each(['draft', 'paid', 'cancelled', 'written_off'])('refuses a %s invoice', async (status) => {
    const { service } = makeService(invoice({ status: status as any }));
    await expect(service.adjustCharge(SCHOOL, 'inv-1', dto(1), ctx)).rejects.toMatchObject({
      response: { code: 'INVOICE_NOT_ADJUSTABLE' },
    });
  });

  it('a posted invoice without its account is refused, nothing written', async () => {
    const { service, dynamoDBClient } = makeService(invoice(), null);
    await expect(service.adjustCharge(SCHOOL, 'inv-1', dto(100), ctx)).rejects.toMatchObject({
      response: { code: 'ACCOUNT_MISSING_FOR_POSTED_INVOICE' },
    });
    expect(dynamoDBClient.transactWrite).not.toHaveBeenCalled();
  });

  it('a retry with the same key replays; the same key for another amount is refused', async () => {
    const { service, dynamoDBClient, store } = makeService();
    await service.adjustCharge(SCHOOL, 'inv-1', dto(1000), ctx);
    const sentinel = items(dynamoDBClient)[4].Put.Item;
    store.set(sentinel.entityKey, sentinel);

    await service.adjustCharge(SCHOOL, 'inv-1', dto(1000), ctx);
    expect(dynamoDBClient.transactWrite).toHaveBeenCalledTimes(1);

    await expect(service.adjustCharge(SCHOOL, 'inv-1', dto(900), ctx)).rejects.toMatchObject({
      status: 409,
      response: { code: 'IDEMPOTENCY_KEY_REUSED' },
    });
  });

  it('a concurrent change rolls back with 409 CONCURRENT_UPDATE', async () => {
    const { service, dynamoDBClient } = makeService();
    dynamoDBClient.transactWrite.mockRejectedValueOnce(
      Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, {}, {}, {}, {}] }),
    );
    await expect(service.adjustCharge(SCHOOL, 'inv-1', dto(1000), ctx)).rejects.toMatchObject({
      status: 409,
      response: { code: 'CONCURRENT_UPDATE' },
    });
  });
});

// Finance switches refuse when the flag store has never been read; these specs run on an empty, known store.
const savedFinanceFlags = process.env.CORE_FLAGS_JSON;
beforeAll(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); });
afterAll(() => { if (savedFinanceFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedFinanceFlags; });
