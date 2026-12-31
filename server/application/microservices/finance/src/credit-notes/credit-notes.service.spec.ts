/**
 * `CreditNotesService` — apply (FIN-5.11) and the rest.
 *
 * Apply lowers the invoice's charge through FIN-5.5's transaction and the
 * note's balance in the same write. While FINANCE_CHARGE_ADJUSTMENTS_ENABLED
 * is not "true" it is refused (404) before any read or write, and create,
 * list, get and cancel keep working either way.
 */

import { BadRequestException, NotFoundException } from '@nestjs/common';
import { applyCreditNoteSchema, createCreditNoteSchema } from '@aibrains/shared-types';
import { CreditNotesService } from './credit-notes.service';
import { InvoicesService } from '../invoices/invoices.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import { FinanceErrors } from '../common/errors/finance-errors';
import type { CreditNoteEntity } from '../common/entities/credit-note.entity';

const SCHOOL = 'school-1';
const APPLY_KEY = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const applyDto = (amount: number, extra: Record<string, unknown> = {}) =>
  ({ invoiceId: 'inv-1', amount, idempotencyKey: APPLY_KEY, ...extra }) as any;
const STUDENT = 'student-1';
const NOTE_ID = 'cn-1';

const ctx = {
  tenantId: 'tenant-1',
  userId: 'user-1',
  jwtToken: 'jwt',
  role: 'TenantAdmin',
  email: 'ops@example.test',
} as any;

function note(over: Partial<CreditNoteEntity> = {}): CreditNoteEntity {
  return {
    tenantId: 'tenant-1',
    entityKey: `CREDIT_NOTE#${SCHOOL}#${NOTE_ID}`,
    entityType: 'CREDIT_NOTE',
    creditNoteId: NOTE_ID,
    studentAccountId: 'acc-1',
    studentId: STUDENT,
    schoolId: SCHOOL,
    amount: 1000,
    remainingAmount: 1000,
    currency: 'NPR',
    type: 'scholarship',
    description: 'Merit scholarship',
    appliedToInvoices: [],
    status: 'active',
    effectiveDate: '2026-11-01',
    approvedBy: 'user-1',
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-01T00:00:00Z',
    createdBy: 'user-1',
    updatedBy: 'user-1',
    version: 1,
    ...over,
  } as CreditNoteEntity;
}

function build(roles: string[] = ['Principal']) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(),
    putItemWithAudit: jest.fn().mockResolvedValue(undefined),
    updateItemWithAudit: jest.fn().mockResolvedValue(undefined),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    getTableName: jest.fn().mockReturnValue('edforge-finance-basic'),
  };
  // Academics places the student at whatever school is asked about, unless a test says otherwise.
  const identity = {
    getStudentInfo: jest.fn(async (studentId: string, c: { schoolId?: string }) => ({ studentId, schoolId: c.schoolId })),
    getSchoolRoles: jest.fn().mockResolvedValue(roles),
    getTenantCurrency: jest.fn().mockResolvedValue('NPR'),
  };
  const service = new CreditNotesService(ddb as any, {} as any, identity as any, {} as any);
  jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
  return { service, ddb, identity };
}

describe("CreditNotesService.create — another school's student (F-19, FIN-1.14)", () => {
  const dto = { studentId: 'student-1', amount: 500, currency: 'NPR', type: 'adjustment', description: 'Fee correction' } as any;
  const ctx = { tenantId: 'tenant-1', userId: 'u-1', email: 'a@b.c', role: 'TenantAdmin', jwtToken: 'jwt' } as any;
  const account = { accountId: 'acc-1', studentId: 'student-1' };

  it('refuses a student academics places at another school, even with an account here', async () => {
    const { service, ddb, identity } = build();
    ddb.getItem.mockResolvedValue(account);
    identity.getStudentInfo.mockResolvedValue({ studentId: 'student-1', schoolId: 'school-y' });

    await expect(service.create('school-x', dto, ctx)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'STUDENT_NOT_IN_SCHOOL' }),
    });
    expect(ddb.putItemWithAudit).not.toHaveBeenCalled();
    expect(identity.getStudentInfo).toHaveBeenCalledWith('student-1', expect.objectContaining({ schoolId: 'school-x' }), { strict: true });
  });

  it('refuses a student academics cannot confirm (lookup failed or not found), writing nothing', async () => {
    const { service, ddb, identity } = build();
    ddb.getItem.mockResolvedValue(account);
    identity.getStudentInfo.mockResolvedValue(null);

    await expect(service.create('school-x', dto, ctx)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'STUDENT_NOT_IN_SCHOOL' }),
    });
    expect(ddb.putItemWithAudit).not.toHaveBeenCalled();
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('creates the credit note for a student of this school', async () => {
    const { service, ddb, identity } = build();
    ddb.getItem.mockResolvedValue(account);
    identity.getStudentInfo.mockResolvedValue({ studentId: 'student-1', schoolId: 'school-x' });

    await service.create('school-x', dto, ctx);

    expect(ddb.putItemWithAudit).toHaveBeenCalledTimes(1);
    const [, note, audit] = ddb.putItemWithAudit.mock.calls[0];
    expect(audit.Put.Item).toMatchObject({
      action: 'credit_note.created',
      subjectType: 'CREDIT_NOTE',
      subjectId: note.creditNoteId,
      studentId: 'student-1',
      amount: note.amount,
    });
  });
});

describe('CreditNotesService.create — concessions need an approver', () => {
  const dto = { studentId: STUDENT, amount: 500, currency: 'NPR', type: 'scholarship', description: 'Merit' } as any;
  const staff = (role: string) => ({ tenantId: 'tenant-1', userId: 'u-1', email: 'a@b.c', role, jwtToken: 'jwt' }) as any;

  it('an Accountant is refused with 403 APPROVER_REQUIRED before any read', async () => {
    const { service, ddb } = build(['Accountant']);
    await expect(service.create(SCHOOL, dto, staff('Accountant'))).rejects.toMatchObject({
      status: 403,
      response: { code: 'APPROVER_REQUIRED', params: { action: 'credit_note_create' } },
    });
    expect(ddb.getItem).not.toHaveBeenCalled();
    expect(ddb.putItemWithAudit).not.toHaveBeenCalled();
  });

  it('a Principal creates it', async () => {
    const { service, ddb } = build(['Principal']);
    ddb.getItem.mockResolvedValue({ accountId: 'acc-1', studentId: STUDENT });
    await service.create(SCHOOL, dto, staff('Principal'));
    expect(ddb.putItemWithAudit).toHaveBeenCalledTimes(1);
  });
});

describe('CreditNotesService.apply — off unless FINANCE_CHARGE_ADJUSTMENTS_ENABLED', () => {
  const dto = applyDto(500);
  const flag = process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
  beforeEach(() => { delete process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED; });
  afterAll(() => { if (flag !== undefined) process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED = flag; });

  it('refuses with 404 CHARGE_ADJUSTMENTS_DISABLED, like a charge adjustment, and says what still works', async () => {
    const { service } = build();

    const err = await service.apply(SCHOOL, NOTE_ID, dto, ctx).catch((e) => e);

    expect(err).toBeInstanceOf(NotFoundException);
    expect(err.getResponse()).toMatchObject({ code: FinanceErrors.CHARGE_ADJUSTMENTS_DISABLED });
    expect(err.getResponse().message).toMatch(/created, viewed and cancelled/);
  });

  it('touches nothing — no client, no read, no write — and logs the attempt', async () => {
    const { service, ddb } = build();
    const warn = (service as any).logger.warn as jest.Mock;

    await expect(service.apply(SCHOOL, 'no-such-note', dto, ctx)).rejects.toMatchObject({
      response: { code: FinanceErrors.CHARGE_ADJUSTMENTS_DISABLED },
    });

    expect(ddb.getClient).not.toHaveBeenCalled();
    expect(ddb.getItem).not.toHaveBeenCalled();
    expect(ddb.transactWrite).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('creditNote=no-such-note'));
  });
});

describe('CreditNotesService.apply — enabled (FIN-5.11)', () => {
  const INVOICE_KEY = `INVOICE#${SCHOOL}#inv-1`;
  const ACCOUNT_KEY = `BILLING_ACCOUNT#${SCHOOL}#${STUDENT}`;
  const flag = process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
  beforeEach(() => { process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED = 'true'; });
  afterAll(() => {
    if (flag === undefined) delete process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
    else process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED = flag;
  });

  function enabled(over: { note?: Partial<CreditNoteEntity>; invoice?: Record<string, unknown> } = {}) {
    const invoice = {
      tenantId: 'tenant-1', entityKey: INVOICE_KEY, invoiceId: 'inv-1', invoiceNumber: 'INV-1', studentId: STUDENT,
      schoolId: SCHOOL, status: 'issued', grandTotal: 4000, amountPaid: 0, amountDue: 4000, dueDate: '2026-12-15',
      currency: 'NPR', version: 2, lineItems: [], ...over.invoice,
    };
    const store = new Map<string, unknown>([
      [`CREDIT_NOTE#${SCHOOL}#${NOTE_ID}`, note(over.note)],
      [INVOICE_KEY, invoice],
      [ACCOUNT_KEY, { tenantId: 'tenant-1', entityKey: ACCOUNT_KEY, accountId: 'acc-1', studentId: STUDENT, balance: 4000, totalPaid: 0, version: 3 }],
    ]);
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: jest.fn().mockReturnValue('t'),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => store.get(key) ?? null),
      transactWrite: jest.fn().mockResolvedValue(undefined),
    };
    const accounts = new StudentAccountsService(ddb as any, { getTenantTimezone: jest.fn().mockResolvedValue(null) } as any);
    const invoices = new InvoicesService(
      ddb as any, { publishInvoiceStatusChanged: jest.fn().mockResolvedValue(undefined) } as any,
      {} as any, {} as any, {} as any, {} as any, accounts, {} as any,
    );
    const identity = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
    const service = new CreditNotesService(ddb as any, {} as any, identity as any, invoices);
    return { service, ddb };
  }
  const items = (ddb: { transactWrite: jest.Mock }) => ddb.transactWrite.mock.calls[0][1] as any[];

  it('applies 600 of a 1,000 note: one transaction lowers the charge and the note', async () => {
    const { service, ddb } = enabled();

    const out = await service.apply(SCHOOL, NOTE_ID, applyDto(600), ctx);

    expect(out).toMatchObject({ remainingAmount: 400, status: 'active' });
    const tx = items(ddb);
    expect(tx).toHaveLength(7);
    const [inv, ledger, account, invAudit, noteUpdate, noteAudit, sentinel] = tx;
    expect(inv.Update.ExpressionAttributeValues).toMatchObject({ ':amountCredited': 600, ':amountDue': 3400, ':newStatus': 'issued' });
    expect(inv.Update.ExpressionAttributeValues[':adjustment'][0]).toMatchObject({ source: 'credit_note', refId: NOTE_ID, amount: 600 });
    expect(ledger.Put.Item).toMatchObject({ entryType: 'adjustment', debit: -600, credit: 0 });
    expect(account.Update.ExpressionAttributeValues).toMatchObject({ ':newBalance': 3400, ':newTotalPaid': 0 });
    expect(invAudit.Put.Item).toMatchObject({ action: 'invoice.charge_adjusted', refs: { creditNoteId: NOTE_ID } });
    expect(noteUpdate.Update).toMatchObject({
      ConditionExpression: '#v = :currentVersion AND #st = :active',
      ExpressionAttributeValues: { ':remaining': 400, ':status': 'active', ':currentVersion': 1 },
    });
    expect(noteAudit.Put.Item).toMatchObject({
      action: 'credit_note.applied', amount: 600, before: { remainingAmount: 1000 }, after: { remainingAmount: 400 },
    });
    expect(sentinel.Put).toMatchObject({
      ConditionExpression: 'attribute_not_exists(entityKey)',
      Item: { entityKey: `ADJUSTMENT_IDEMPOTENCY#${SCHOOL}#${APPLY_KEY}`, creditNoteId: NOTE_ID, invoiceId: 'inv-1' },
    });
  });

  it('using the whole note marks it applied', async () => {
    const { service, ddb } = enabled();
    const out = await service.apply(SCHOOL, NOTE_ID, applyDto(1000), ctx);
    expect(out.status).toBe('applied');
    expect(items(ddb)[4].Update.ExpressionAttributeValues).toMatchObject({ ':status': 'applied', ':gsi1sk': 'CREDIT_NOTE#applied#2026-11-01' });
  });

  it.each([
    ['more than the note has left', { note: { remainingAmount: 300 } }, 500, 'CREDIT_NOTE_BALANCE_EXCEEDED'],
    ['a note that is not active', { note: { status: 'cancelled' as const } }, 500, 'CREDIT_NOTE_NOT_ACTIVE'],
    ["another student's invoice", { invoice: { studentId: 'student-2' } }, 500, 'CREDIT_NOTE_STUDENT_MISMATCH'],
    ['more than the invoice owes', { invoice: { amountDue: 400 } }, 500, 'ADJUSTMENT_EXCEEDS_AMOUNT_DUE'],
    ['a paid invoice', { invoice: { status: 'paid', amountDue: 0 } }, 500, 'INVOICE_NOT_ADJUSTABLE'],
    ['a note not yet in effect', { note: { effectiveDate: '2099-01-01' } }, 500, 'CREDIT_NOTE_NOT_EFFECTIVE'],
    ['an expired note', { note: { expiryDate: '2000-01-01' } }, 500, 'CREDIT_NOTE_EXPIRED'],
    ['an invoice in another currency', { invoice: { currency: 'USD' } }, 500, 'CREDIT_NOTE_CURRENCY_MISMATCH'],
    ['a legacy refund-type note', { note: { type: 'refund' as const } }, 500, 'CREDIT_NOTE_TYPE_NOT_APPLICABLE'],
    ['a legacy adjustment-type note', { note: { type: 'adjustment' as const } }, 500, 'CREDIT_NOTE_TYPE_NOT_APPLICABLE'],
  ])('refuses %s and writes nothing', async (_name, over, amount, code) => {
    const { service, ddb } = enabled(over as any);
    await expect(service.apply(SCHOOL, NOTE_ID, applyDto(amount), ctx)).rejects.toMatchObject({
      response: { code },
    });
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('a concurrent change rolls back with 409 CONCURRENT_UPDATE', async () => {
    const { service, ddb } = enabled();
    ddb.transactWrite.mockRejectedValueOnce(
      Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{}, {}, {}, {}, { Code: 'ConditionalCheckFailed' }, {}, {}] }),
    );
    await expect(service.apply(SCHOOL, NOTE_ID, applyDto(500), ctx)).rejects.toMatchObject({
      status: 409, response: { code: 'CONCURRENT_UPDATE' },
    });
  });
});

describe('CreditNotesService.apply — idempotency key', () => {
  const INVOICE_KEY = `INVOICE#${SCHOOL}#inv-1`;
  const ACCOUNT_KEY = `BILLING_ACCOUNT#${SCHOOL}#${STUDENT}`;
  const SENTINEL_KEY = `ADJUSTMENT_IDEMPOTENCY#${SCHOOL}#${APPLY_KEY}`;
  const flag = process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
  beforeEach(() => { process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED = 'true'; });
  afterAll(() => {
    if (flag === undefined) delete process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED;
    else process.env.FINANCE_CHARGE_ADJUSTMENTS_ENABLED = flag;
  });

  function harness(noteOver: Partial<CreditNoteEntity> = {}) {
    const store = new Map<string, unknown>([
      [`CREDIT_NOTE#${SCHOOL}#${NOTE_ID}`, note(noteOver)],
      [INVOICE_KEY, {
        tenantId: 'tenant-1', entityKey: INVOICE_KEY, invoiceId: 'inv-1', invoiceNumber: 'INV-1', studentId: STUDENT,
        schoolId: SCHOOL, status: 'issued', grandTotal: 4000, amountPaid: 0, amountDue: 4000, dueDate: '2026-12-15',
        currency: 'NPR', version: 2, lineItems: [],
      }],
      [ACCOUNT_KEY, { tenantId: 'tenant-1', entityKey: ACCOUNT_KEY, accountId: 'acc-1', studentId: STUDENT, balance: 4000, totalPaid: 0, version: 3 }],
    ]);
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: jest.fn().mockReturnValue('t'),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => store.get(key) ?? null),
      transactWrite: jest.fn(async (_c: unknown, items: any[]) => {
        const sentinel = items.at(-1).Put.Item;
        if (store.has(sentinel.entityKey)) {
          throw Object.assign(new Error('x'), {
            name: 'TransactionCanceledException',
            CancellationReasons: items.map((_, i) => (i === items.length - 1 ? { Code: 'ConditionalCheckFailed' } : {})),
          });
        }
        store.set(sentinel.entityKey, sentinel);
        store.set(`CREDIT_NOTE#${SCHOOL}#${NOTE_ID}`, {
          ...(store.get(`CREDIT_NOTE#${SCHOOL}#${NOTE_ID}`) as object),
          remainingAmount: items[4].Update.ExpressionAttributeValues[':remaining'],
          status: items[4].Update.ExpressionAttributeValues[':status'],
        });
      }),
    };
    const accounts = new StudentAccountsService(ddb as any, { getTenantTimezone: jest.fn().mockResolvedValue(null) } as any);
    const invoices = new InvoicesService(
      ddb as any, { publishInvoiceStatusChanged: jest.fn().mockResolvedValue(undefined) } as any,
      {} as any, {} as any, {} as any, {} as any, accounts, {} as any,
    );
    const identity = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
    const service = new CreditNotesService(ddb as any, {} as any, identity as any, invoices);
    return { service, ddb, store };
  }

  it('the schema requires a uuid key', () => {
    expect(applyCreditNoteSchema.safeParse({ invoiceId: '3f1d0a34-9f47-4a3b-8b3c-2f4f4d1c9e01', amount: 10 }).success).toBe(false);
    expect(
      applyCreditNoteSchema.safeParse({ invoiceId: '3f1d0a34-9f47-4a3b-8b3c-2f4f4d1c9e01', amount: 10, idempotencyKey: APPLY_KEY }).success,
    ).toBe(true);
  });

  it('a retry with the same key posts once and returns the note as it stands', async () => {
    const { service, ddb } = harness();
    const first = await service.apply(SCHOOL, NOTE_ID, applyDto(600), ctx);
    const again = await service.apply(SCHOOL, NOTE_ID, applyDto(600), ctx);
    expect(ddb.transactWrite).toHaveBeenCalledTimes(1);
    expect(again).toMatchObject({ id: NOTE_ID, remainingAmount: 400 });
    expect(first.remainingAmount).toBe(400);
  });

  it('a retry after the note was spent replays instead of refusing it as not active', async () => {
    const { service, ddb } = harness();
    await service.apply(SCHOOL, NOTE_ID, applyDto(1000), ctx);
    const again = await service.apply(SCHOOL, NOTE_ID, applyDto(1000), ctx);
    expect(ddb.transactWrite).toHaveBeenCalledTimes(1);
    expect(again).toMatchObject({ status: 'applied', remainingAmount: 0 });
  });

  it('the same key for another amount is refused with 409 IDEMPOTENCY_KEY_REUSED', async () => {
    const { service, ddb } = harness();
    await service.apply(SCHOOL, NOTE_ID, applyDto(600), ctx);
    await expect(service.apply(SCHOOL, NOTE_ID, applyDto(300), ctx)).rejects.toMatchObject({
      status: 409, response: { code: 'IDEMPOTENCY_KEY_REUSED' },
    });
    expect(ddb.transactWrite).toHaveBeenCalledTimes(1);
  });

  it("a key a charge adjustment used is refused, even for the same invoice", async () => {
    const { service, store, ddb } = harness();
    store.set(SENTINEL_KEY, { entityKey: SENTINEL_KEY, invoiceId: 'inv-1', adjustmentId: 'adj-1', requestHash: 'x' });
    await expect(service.apply(SCHOOL, NOTE_ID, applyDto(600), ctx)).rejects.toMatchObject({
      status: 409, response: { code: 'IDEMPOTENCY_KEY_REUSED' },
    });
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('losing the race to a concurrent request with the same key replays its result', async () => {
    const { service, ddb, store } = harness();
    const real = ddb.transactWrite.getMockImplementation()!;
    ddb.transactWrite.mockImplementationOnce(async (c: unknown, items: any[]) => {
      await real(c, items);
      throw Object.assign(new Error('x'), {
        name: 'TransactionCanceledException',
        CancellationReasons: items.map((_, i) => (i === items.length - 1 ? { Code: 'ConditionalCheckFailed' } : {})),
      });
    });
    const out = await service.apply(SCHOOL, NOTE_ID, applyDto(600), ctx);
    expect(out).toMatchObject({ remainingAmount: 400 });
    expect(store.has(SENTINEL_KEY)).toBe(true);
  });
});

describe('createCreditNoteSchema — V1 types', () => {
  const body = (type: string) => ({ studentId: '3f1d0a34-9f47-4a3b-8b3c-2f4f4d1c9e01', amount: 100, type, description: 'x', effectiveDate: '2026-11-01' });
  it.each(['scholarship', 'grant', 'fee_waiver'])('accepts %s', (type) => {
    expect(createCreditNoteSchema.safeParse(body(type)).success).toBe(true);
  });
  it.each(['refund', 'adjustment'])('refuses %s', (type) => {
    expect(createCreditNoteSchema.safeParse(body(type)).success).toBe(false);
  });
});

describe('CreditNotesService — the rest is untouched', () => {
  it('create still writes the credit note, against an existing billing account', async () => {
    const { service, ddb } = build();
    ddb.getItem.mockResolvedValue({ accountId: 'acc-1', schoolId: SCHOOL, studentId: STUDENT, balance: 0 });

    const created = await service.create(
      SCHOOL,
      {
        studentId: STUDENT,
        amount: 1000,
        currency: 'NPR',
        type: 'scholarship',
        description: 'Merit scholarship',
        effectiveDate: '2026-11-01',
      } as any,
      ctx,
    );

    expect(ddb.putItemWithAudit).toHaveBeenCalledTimes(1);
    expect(created).toMatchObject({ amount: 1000, remainingAmount: 1000, status: 'active' });
  });

  it("records the billing account's id, not its storage key", async () => {
    // BillingAccount carries `accountId`; reading a `studentAccountId` that
    // does not exist fell back to the entity key BILLING_ACCOUNT#<school>#<student>.
    const { service, ddb } = build();
    ddb.getItem.mockResolvedValue({ accountId: 'acc-1', schoolId: SCHOOL, studentId: STUDENT, balance: 0 });

    const created = await service.create(
      SCHOOL,
      { studentId: STUDENT, amount: 1000, type: 'scholarship', description: 'x', effectiveDate: '2026-11-01' } as any,
      ctx,
    );

    expect(created.studentAccountId).toBe('acc-1');
    expect(ddb.putItemWithAudit.mock.calls[0][1]).toMatchObject({ studentAccountId: 'acc-1' });
  });

  it('create still refuses a student with no billing account', async () => {
    const { service, ddb } = build();
    ddb.getItem.mockResolvedValue(null);

    await expect(
      service.create(SCHOOL, { studentId: STUDENT, amount: 1, type: 'grant', description: 'x', effectiveDate: '2026-11-01' } as any, ctx),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(ddb.putItemWithAudit).not.toHaveBeenCalled();
  });

  it('list still reads the school partition', async () => {
    const { service, ddb } = build();
    ddb.queryGSI.mockResolvedValue({ items: [note()], hasMore: false });

    const res = await service.list(SCHOOL, ctx);

    expect(res.items).toHaveLength(1);
    expect(ddb.queryGSI.mock.calls[0][1]).toBe('GSI1');
  });

  it('get still returns the note, and 404s when missing', async () => {
    const { service, ddb } = build();
    ddb.getItem.mockResolvedValueOnce(note()).mockResolvedValueOnce(null);

    await expect(service.get(SCHOOL, NOTE_ID, ctx)).resolves.toMatchObject({ id: NOTE_ID });
    await expect(service.get(SCHOOL, NOTE_ID, ctx)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('cancel still withdraws an active note — the way to undo one issued in error', async () => {
    const { service, ddb } = build();
    ddb.getItem.mockResolvedValue(note());

    const withdraw = jest.fn();
    (service as any).paperCheck = { withdraw };

    await service.cancel(SCHOOL, NOTE_ID, ctx);

    // A printed copy's check code has to answer "withdrawn" from now on.
    expect(withdraw).toHaveBeenCalledWith(NOTE_ID, ctx.tenantId);

    expect(ddb.updateItemWithAudit).toHaveBeenCalledTimes(1);
    expect(ddb.updateItemWithAudit.mock.calls[0][4]).toMatchObject({ ':status': 'cancelled' });
    expect(ddb.updateItemWithAudit.mock.calls[0][7].Put.Item).toMatchObject({
      action: 'credit_note.cancelled',
      subjectId: NOTE_ID,
      before: { status: 'active' },
      after: { status: 'cancelled' },
    });
  });

  it('cancel still refuses a note that is not active', async () => {
    const { service, ddb } = build();
    ddb.getItem.mockResolvedValue(note({ status: 'cancelled' }));

    await expect(service.cancel(SCHOOL, NOTE_ID, ctx)).rejects.toBeInstanceOf(BadRequestException);
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });
});

// Finance switches refuse when the flag store has never been read; these specs run on an empty, known store.
const savedFinanceFlags = process.env.CORE_FLAGS_JSON;
beforeAll(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); });
afterAll(() => { if (savedFinanceFlags === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = savedFinanceFlags; });
