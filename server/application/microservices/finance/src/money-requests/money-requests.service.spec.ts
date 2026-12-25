/**
 * #2357 — money requests: ask, approve, decline, withdraw. Asking changes
 * nothing; approving makes the change as the principal through the kind's own
 * service; a failed change leaves the request waiting.
 */

import { Logger } from '@nestjs/common';
import { createMoneyRequestSchema } from '@aibrains/shared-types';
import { MoneyRequestsService } from './money-requests.service';
import { moneyRequestKey } from '../common/entities/money-request.entity';
import { FinanceErrors } from '../common/errors/finance-errors';
import * as financeFlags from '../common/flags/finance-flags';

const T = 'tenant-1';
const S = 'school-1';
const STU = '11111111-1111-4111-8111-111111111111';
const INV = '22222222-2222-4222-8222-222222222222';
const PAY = '33333333-3333-4333-8333-333333333333';
const KEY = '11111111-1111-4111-8111-111111111111';
const ctx = (userId: string) => ({ tenantId: T, userId, jwtToken: 'jwt', email: 'e', role: 'SchoolStaff' }) as any;
const code = (e: any) => e?.response?.code;
const failing = (p: Promise<unknown>) => p.then(() => undefined, (e) => e);

const creditNoteBody = { kind: 'credit_note', reason: 'Sibling discount agreed', creditNote: { studentId: STU, amount: 450, type: 'scholarship', description: 'Aid', effectiveDate: '2026-12-01' } } as any;

function build(roles: Record<string, string[]>, rows: Record<string, any> = {}) {
  const store = new Map<string, any>(Object.entries(rows));
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 't',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => store.get(key) ?? (key.startsWith('BILLING_ACCOUNT#') ? { balance: 6000, totalPaid: 0 } : null)),
    queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, sk: string) => ({
      items: [...store.values()].filter((r) => r.entityType === 'MONEY_REQUEST' && r.gsi1sk.startsWith(sk)),
      hasMore: false,
    })),
    putItemWithAudit: jest.fn(async (_c: unknown, item: any) => {
      if (store.has(item.entityKey)) throw Object.assign(new Error('exists'), { name: 'TransactionCanceledException' });
      store.set(item.entityKey, item);
    }),
    updateItem: jest.fn(async (_c: unknown, _t: string, key: string, _u: string, v: any) => {
      const r = { ...store.get(key), status: v[':to'], gsi1sk: v[':sk'], version: store.get(key).version + 1, updatedAt: v[':now'] };
      store.set(key, r);
      return r;
    }),
    updateItemWithAudit: jest.fn(async (_c: unknown, _t: string, key: string, _u: string, v: any) => {
      const fields = Object.fromEntries(Object.entries(v).filter(([k]) => k.startsWith(':f_')).map(([k, x]) => [k.slice(3), x]));
      const r = { ...store.get(key), ...fields, status: v[':to'], gsi1sk: v[':sk'], version: store.get(key).version + 1 };
      store.set(key, r);
      return r;
    }),
  };
  const identity = {
    getSchoolRoles: jest.fn(async (userId: string) => roles[userId] ?? []),
    getTenantTimezone: jest.fn().mockResolvedValue('UTC'),
    getTenantCurrency: jest.fn().mockResolvedValue('USD'),
  };
  const made = (prefix: string, idOf: (o: any) => string) => jest.fn(async (_s: string, _dto: unknown, _c: unknown, o: any = {}) => {
    const id = idOf(o) ?? 'made-1';
    store.set(`${prefix}#${S}#${id}`, { entityKey: `${prefix}#${S}#${id}` });
    return { id };
  });
  const creditNotes = { create: made('CREDIT_NOTE', (o) => o.creditNoteId) };
  const invoices = { update: jest.fn().mockResolvedValue({}) };
  const payments = {
    voidPayment: jest.fn().mockResolvedValue({}),
    setChequeClearance: jest.fn(async (_s: string, id: string) => { store.set(`PAYMENT#${S}#${id}`, { ...store.get(`PAYMENT#${S}#${id}`), clearance: 'bounced' }); return {}; }),
    isPastDayClose: jest.fn().mockResolvedValue(true),
  };
  const plans = { create: made('INSTALMENT', (o) => o.planId) };
  const discountRules = { create: made('DISCOUNT_RULE', (o) => o.discountRuleId), update: jest.fn().mockResolvedValue({}) };
  const service = new MoneyRequestsService(ddb as any, identity as any, creditNotes as any, invoices as any, payments as any, plans as any, discountRules as any);
  return { service, ddb, store, creditNotes, invoices, payments, plans, discountRules };
}

const roles = { 'both-1': ['Accountant', 'Principal'], 'acct-1': ['Accountant'], 'vp-1': ['VicePrincipal'], 'p-1': ['Principal'], 'p-2': ['Principal'], 't-1': ['Teacher'] };

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('createMoneyRequestSchema', () => {
  it('carries exactly the field its kind names', () => {
    expect(createMoneyRequestSchema.safeParse({ kind: 'invoice_void', reason: 'x', invoiceId: INV }).success).toBe(true);
    expect(createMoneyRequestSchema.safeParse({ kind: 'invoice_void', reason: 'x' }).success).toBe(false);
    expect(createMoneyRequestSchema.safeParse({ kind: 'invoice_void', reason: 'x', invoiceId: INV, paymentId: PAY }).success).toBe(false);
    expect(createMoneyRequestSchema.safeParse({ kind: 'payment_void', reason: '', paymentId: PAY }).success).toBe(false);
    expect(createMoneyRequestSchema.safeParse({ kind: 'cheque_bounce', reason: 'Returned', paymentId: PAY }).success).toBe(true);
    expect(createMoneyRequestSchema.safeParse({ kind: 'discount_rule_change', reason: 'x', discountRuleId: PAY }).success).toBe(false);
    expect(createMoneyRequestSchema.safeParse({ kind: 'discount_rule_change', reason: 'x', discountRuleId: PAY, discountRuleChange: { value: 5 } }).success).toBe(true);
  });
});

describe('asking', () => {
  it('a credit note with a newer reason is refused at ask time while finCreditNoteReasons is off, and asked for once it is on', async () => {
    const newReason = { ...creditNoteBody, creditNote: { ...creditNoteBody.creditNote, type: 'sibling_discount' } };
    const flag = jest.spyOn(financeFlags, 'financeFlagOn').mockImplementation(async (key) => key !== 'finCreditNoteReasons');
    const off = build(roles);
    expect(code(await failing(off.service.create(S, newReason, ctx('acct-1'))))).toBe(FinanceErrors.FEATURE_DISABLED);
    expect(off.ddb.putItemWithAudit).not.toHaveBeenCalled();
    flag.mockResolvedValue(true);
    const on = build(roles);
    await expect(on.service.create(S, newReason, ctx('acct-1'))).resolves.toMatchObject({ kind: 'credit_note', status: 'pending' });
  });

  it('an accountant asks; nothing else is written or changed', async () => {
    const { service, ddb, creditNotes } = build(roles);
    const r = await service.create(S, creditNoteBody, ctx('acct-1'));
    expect(r).toMatchObject({ kind: 'credit_note', status: 'pending', amount: 450, currency: 'USD', studentIds: [STU], requestedBy: 'acct-1' });
    expect(ddb.putItemWithAudit).toHaveBeenCalledTimes(1);
    expect(creditNotes.create).not.toHaveBeenCalled();
  });

  it('a vice principal cannot ask for anything, a plan included', async () => {
    const { service } = build(roles);
    const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const plan = { studentId: STU, instalments: [{ dueDate: inDays(5), amount: 3000 }, { dueDate: inDays(35), amount: 3000 }] };
    expect(code(await failing(service.create(S, { kind: 'instalment_plan', reason: 'Hardship', plan } as any, ctx('vp-1'))))).toBe(FinanceErrors.MONEY_ACTION_NOT_ALLOWED);
    expect(code(await failing(service.create(S, creditNoteBody, ctx('vp-1'))))).toBe(FinanceErrors.MONEY_ACTION_NOT_ALLOWED);
    expect(code(await failing(service.create(S, creditNoteBody, ctx('t-1'))))).toBe(FinanceErrors.MONEY_ACTION_NOT_ALLOWED);
  });

  it('sending the same request twice with a key makes one; a different body with that key is refused', async () => {
    const { service, ddb } = build(roles);
    const a = await service.create(S, { ...creditNoteBody, idempotencyKey: KEY }, ctx('acct-1'));
    const b = await service.create(S, { ...creditNoteBody, idempotencyKey: KEY }, ctx('acct-1'));
    expect(b.id).toBe(a.id);
    expect(ddb.putItemWithAudit).toHaveBeenCalledTimes(1);
    const other = { ...creditNoteBody, reason: 'Another', idempotencyKey: KEY };
    expect(code(await failing(service.create(S, other, ctx('acct-1'))))).toBe(FinanceErrors.MONEY_REQUEST_KEY_REUSED);
  });

  it('one waiting request per invoice', async () => {
    const invoice = { entityKey: `INVOICE#${S}#${INV}`, invoiceId: INV, studentId: STU, status: 'issued', amountPaid: 0, amountDue: 900, currency: 'USD' };
    const { service } = build(roles, { [invoice.entityKey]: invoice });
    const body = { kind: 'invoice_void', reason: 'Billed twice', invoiceId: INV } as any;
    await expect(service.create(S, body, ctx('acct-1'))).resolves.toMatchObject({ amount: 900, targetId: INV });
    expect(code(await failing(service.create(S, body, ctx('acct-1'))))).toBe(FinanceErrors.MONEY_REQUEST_ALREADY_OPEN);
  });

  it('refuses an invoice that holds payments, and a draft', async () => {
    const paid = { entityKey: `INVOICE#${S}#${INV}`, invoiceId: INV, studentId: STU, status: 'partially_paid', amountPaid: 100, amountDue: 800, currency: 'USD' };
    const { service } = build(roles, { [paid.entityKey]: paid });
    expect(code(await failing(service.create(S, { kind: 'invoice_void', reason: 'x', invoiceId: INV } as any, ctx('acct-1'))))).toBe(FinanceErrors.MONEY_REQUEST_TARGET_INVALID);
    const draft = build(roles, { [paid.entityKey]: { ...paid, status: 'draft', amountPaid: 0 } });
    expect(code(await failing(draft.service.create(S, { kind: 'invoice_void', reason: 'x', invoiceId: INV } as any, ctx('acct-1'))))).toBe(FinanceErrors.MONEY_REQUEST_TARGET_INVALID);
  });

  it('a bounced cheque from a closed day is asked for; one from the open day needs no request', async () => {
    const payment = { entityKey: `PAYMENT#${S}#${PAY}`, paymentId: PAY, studentId: STU, status: 'completed', gateway: 'cheque', amount: 500, currency: 'USD' };
    const { service, payments } = build(roles, { [payment.entityKey]: payment });
    payments.isPastDayClose.mockResolvedValue(false);
    const body = { kind: 'cheque_bounce', reason: 'Returned by the bank', paymentId: PAY } as any;
    expect(code(await failing(service.create(S, body, ctx('acct-1'))))).toBe(FinanceErrors.PAYMENT_VOID_NEEDS_NO_APPROVAL);
    payments.isPastDayClose.mockResolvedValue(true);
    await expect(service.create(S, body, ctx('acct-1'))).resolves.toMatchObject({ kind: 'cheque_bounce', amount: 500, targetId: PAY });
    expect(payments.setChequeClearance).not.toHaveBeenCalled();
  });

  it('refuses a bounce for a payment that is not a cheque, or a cheque already settled', async () => {
    const cash = { entityKey: `PAYMENT#${S}#${PAY}`, paymentId: PAY, studentId: STU, status: 'completed', gateway: 'cash', amount: 500, currency: 'USD' };
    const body = { kind: 'cheque_bounce', reason: 'x', paymentId: PAY } as any;
    expect(code(await failing(build(roles, { [cash.entityKey]: cash }).service.create(S, body, ctx('acct-1'))))).toBe(FinanceErrors.MONEY_REQUEST_TARGET_INVALID);
    const cleared = { ...cash, gateway: 'cheque', clearance: 'cleared' };
    expect(code(await failing(build(roles, { [cash.entityKey]: cleared }).service.create(S, body, ctx('acct-1'))))).toBe(FinanceErrors.MONEY_REQUEST_TARGET_INVALID);
  });

  it('a discount rule change is asked for only when it gives more off', async () => {
    const rule = { entityKey: `DISCOUNT_RULE#${S}#rule-1`, discountRuleId: 'rule-1', type: 'percentage', value: 10, applicableFeeTypes: ['tuition'], condition: { type: 'sibling', minSiblings: 2 }, isActive: true };
    const { service, discountRules } = build(roles, { [rule.entityKey]: rule });
    const RID = '55555555-5555-4555-8555-555555555555';
    const b2 = build(roles, { [`DISCOUNT_RULE#${S}#${RID}`]: { ...rule, entityKey: `DISCOUNT_RULE#${S}#${RID}`, discountRuleId: RID } });
    expect(code(await failing(b2.service.create(S, { kind: 'discount_rule_change', reason: 'x', discountRuleId: RID, discountRuleChange: { value: 5 } } as any, ctx('acct-1'))))).toBe(FinanceErrors.DISCOUNT_RULE_CHANGE_NEEDS_NO_APPROVAL);
    const r = await b2.service.create(S, { kind: 'discount_rule_change', reason: 'More aid', discountRuleId: RID, discountRuleChange: { value: 20 } } as any, ctx('acct-1'));
    expect(r).toMatchObject({ targetId: RID, details: { discountRuleChange: { value: 20 } } });
    await b2.service.approve(S, r.id, undefined, ctx('p-1'));
    expect(b2.discountRules.update).toHaveBeenCalledWith(S, RID, { value: 20 }, expect.objectContaining({ userId: 'p-1' }));
    expect(discountRules.update).not.toHaveBeenCalled();
    void service;
  });

  it("a payment from today, before the day's close, needs no request", async () => {
    const payment = { entityKey: `PAYMENT#${S}#${PAY}`, paymentId: PAY, studentId: STU, status: 'completed', amount: 500, currency: 'USD' };
    const { service, payments } = build(roles, { [payment.entityKey]: payment });
    payments.isPastDayClose.mockResolvedValue(false);
    expect(code(await failing(service.create(S, { kind: 'payment_void', reason: 'x', paymentId: PAY } as any, ctx('acct-1'))))).toBe(FinanceErrors.PAYMENT_VOID_NEEDS_NO_APPROVAL);
    payments.isPastDayClose.mockResolvedValue(true);
    await expect(service.create(S, { kind: 'payment_void', reason: 'x', paymentId: PAY } as any, ctx('acct-1'))).resolves.toMatchObject({ amount: 500, studentIds: [STU] });
  });
});

describe('void requests still waiting for a bill', () => {
  const row = (id: string, kind: string, targetId: string, status: string) => [
    moneyRequestKey(S, id),
    { entityKey: moneyRequestKey(S, id), entityType: 'MONEY_REQUEST', schoolId: S, requestId: id, kind, targetId, status, gsi1sk: `MONEY_REQUEST#${status}#2026-12-01` },
  ] as const;

  it('returns the pending and approving voids of those bills only', async () => {
    const { service } = build(roles, Object.fromEntries([
      row('r1', 'invoice_void', 'a', 'pending'),
      row('r2', 'invoice_void', 'b', 'approving'),
      row('r3', 'invoice_void', 'a', 'declined'),
      row('r4', 'invoice_void', 'z', 'pending'),
      row('r5', 'payment_void', 'a', 'pending'),
    ]));
    const found = await service.openVoidRequests(S, ['a', 'b'], ctx('acct-1'));
    expect(found.map((r) => r.requestId).sort()).toEqual(['r1', 'r2']);
  });
});

describe('deciding', () => {
  async function asked() {
    const b = build(roles);
    const r = await b.service.create(S, creditNoteBody, ctx('acct-1'));
    return { ...b, id: r.id };
  }

  it('the principal approves: the credit note is made as the principal and the request names it', async () => {
    const { service, creditNotes, id } = await asked();
    const r = await service.approve(S, id, 'ok', ctx('p-1'));
    expect(r).toMatchObject({ status: 'approved', decidedBy: 'p-1', resultId: id, approvalNotes: 'ok' });
    expect(creditNotes.create).toHaveBeenCalledWith(S, creditNoteBody.creditNote, expect.objectContaining({ userId: 'p-1', moneyRequestId: id }), { creditNoteId: id });
    expect(code(await failing(service.approve(S, id, undefined, ctx('p-2'))))).toBe(FinanceErrors.MONEY_REQUEST_NOT_PENDING);
  });

  it('the accountant and the vice principal cannot approve or decline', async () => {
    const { service, creditNotes, id } = await asked();
    for (const who of ['acct-1', 'vp-1']) {
      expect(code(await failing(service.approve(S, id, undefined, ctx(who))))).toBe(FinanceErrors.APPROVER_REQUIRED);
      expect(code(await failing(service.decline(S, id, 'no', ctx(who))))).toBe(FinanceErrors.APPROVER_REQUIRED);
    }
    expect(creditNotes.create).not.toHaveBeenCalled();
  });

  it('an admin approving their own request is recorded as done without a second person', async () => {
    const { service, creditNotes } = build(roles);
    const admin = () => ({ ...ctx('admin-1'), role: 'TenantAdmin' });
    const r = await service.create(S, creditNoteBody, admin());
    await expect(service.approve(S, r.id, undefined, admin())).resolves.toMatchObject({ status: 'approved', decidedBy: 'admin-1' });
    expect(creditNotes.create).toHaveBeenCalledWith(S, creditNoteBody.creditNote, expect.objectContaining({ noSecondPerson: true }), expect.anything());
  });

  it('a principal never approves their own request', async () => {
    const { service, creditNotes } = build(roles);
    const r = await service.create(S, creditNoteBody, ctx('p-1'));
    expect(code(await failing(service.approve(S, r.id, undefined, ctx('p-1'))))).toBe(FinanceErrors.SELF_APPROVAL);
    expect(creditNotes.create).not.toHaveBeenCalled();
    await expect(service.approve(S, r.id, undefined, ctx('p-2'))).resolves.toMatchObject({ status: 'approved' });
  });

  it('a change that fails leaves the request waiting', async () => {
    const { service, creditNotes, store, id } = await asked();
    creditNotes.create.mockRejectedValueOnce(new Error('account changed'));
    await expect(service.approve(S, id, undefined, ctx('p-1'))).rejects.toThrow('account changed');
    expect(store.get(moneyRequestKey(S, id))).toMatchObject({ status: 'pending' });
  });

  it('approving each kind calls its own service', async () => {
    const invoice = { entityKey: `INVOICE#${S}#${INV}`, invoiceId: INV, studentId: STU, status: 'overdue', amountPaid: 0, amountDue: 900, currency: 'USD' };
    const payment = { entityKey: `PAYMENT#${S}#${PAY}`, paymentId: PAY, studentId: STU, status: 'completed', amount: 500, currency: 'USD' };
    const { service, invoices, payments } = build(roles, { [invoice.entityKey]: invoice, [payment.entityKey]: payment });
    const v = await service.create(S, { kind: 'invoice_void', reason: 'Billed twice', invoiceId: INV } as any, ctx('acct-1'));
    const p = await service.create(S, { kind: 'payment_void', reason: 'Wrong family', paymentId: PAY } as any, ctx('acct-1'));
    await service.approve(S, v.id, undefined, ctx('p-1'));
    await service.approve(S, p.id, undefined, ctx('p-1'));
    expect(invoices.update).toHaveBeenCalledWith(S, INV, { status: 'cancelled', reason: 'Billed twice' }, expect.objectContaining({ userId: 'p-1' }));
    expect(payments.voidPayment).toHaveBeenCalledWith(S, PAY, 'Wrong family', expect.objectContaining({ userId: 'p-1' }));
  });

  it('an approval that stopped after making the credit note, retried, makes no second one', async () => {
    const { service, creditNotes, ddb, store, id } = await asked();
    ddb.updateItemWithAudit.mockRejectedValueOnce(new Error('function stopped'));
    await expect(service.approve(S, id, undefined, ctx('p-1'))).rejects.toThrow('function stopped');
    const key = moneyRequestKey(S, id);
    expect(store.get(key)).toMatchObject({ status: 'approving' });
    store.set(key, { ...store.get(key), updatedAt: new Date(Date.now() - 11 * 60_000).toISOString() });
    await expect(service.approve(S, id, undefined, ctx('p-2'))).resolves.toMatchObject({ status: 'approved', resultId: id });
    expect(creditNotes.create).toHaveBeenCalledTimes(1);
  });

  it('the same holds for a plan and a new discount rule', async () => {
    const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const plan = { studentId: STU, instalments: [{ dueDate: inDays(5), amount: 3000 }, { dueDate: inDays(35), amount: 3000 }] };
    const rule = { name: 'Staff children', academicYearId: '44444444-4444-4444-8444-444444444444', type: 'fixed', value: 200, applicableFeeTypes: ['tuition'], condition: { type: 'sibling', minSiblings: 2 }, priority: 0 };
    for (const [body, made] of [
      [{ kind: 'instalment_plan', reason: 'Hardship', plan }, 'plans'],
      [{ kind: 'discount_rule', reason: 'Staff benefit', discountRule: rule }, 'discountRules'],
    ] as const) {
      const b = build(roles);
      const r = await b.service.create(S, body as any, ctx('acct-1'));
      b.ddb.updateItemWithAudit.mockRejectedValueOnce(new Error('function stopped'));
      await expect(b.service.approve(S, r.id, undefined, ctx('p-1'))).rejects.toThrow('function stopped');
      const key = moneyRequestKey(S, r.id);
      b.store.set(key, { ...b.store.get(key), updatedAt: new Date(Date.now() - 11 * 60_000).toISOString() });
      await expect(b.service.approve(S, r.id, undefined, ctx('p-1'))).resolves.toMatchObject({ status: 'approved', resultId: r.id });
      expect((b as any)[made].create).toHaveBeenCalledTimes(1);
    }
  });

  it('a retried approval of a void or bounce already made does not make it again', async () => {
    const payment = { entityKey: `PAYMENT#${S}#${PAY}`, paymentId: PAY, studentId: STU, status: 'completed', gateway: 'cheque', amount: 500, currency: 'USD' };
    const { service, payments, ddb, store } = build(roles, { [payment.entityKey]: payment });
    const r = await service.create(S, { kind: 'cheque_bounce', reason: 'Returned by the bank', paymentId: PAY } as any, ctx('acct-1'));
    ddb.updateItemWithAudit.mockRejectedValueOnce(new Error('function stopped'));
    await expect(service.approve(S, r.id, undefined, ctx('p-1'))).rejects.toThrow('function stopped');
    const key = moneyRequestKey(S, r.id);
    store.set(key, { ...store.get(key), updatedAt: new Date(Date.now() - 11 * 60_000).toISOString() });
    await expect(service.approve(S, r.id, undefined, ctx('p-1'))).resolves.toMatchObject({ status: 'approved', resultId: PAY });
    expect(payments.setChequeClearance).toHaveBeenCalledTimes(1);
    expect(payments.setChequeClearance).toHaveBeenCalledWith(S, PAY, { outcome: 'bounced', reason: 'Returned by the bank' }, expect.objectContaining({ userId: 'p-1' }));
  });

  it('a retried approval of an invoice void already made ends approved', async () => {
    const invoice = { entityKey: `INVOICE#${S}#${INV}`, invoiceId: INV, studentId: STU, status: 'overdue', amountPaid: 0, amountDue: 900, currency: 'USD' };
    const { service, invoices, ddb, store } = build(roles, { [invoice.entityKey]: invoice });
    const r = await service.create(S, { kind: 'invoice_void', reason: 'Billed twice', invoiceId: INV } as any, ctx('acct-1'));
    ddb.updateItemWithAudit.mockRejectedValueOnce(new Error('function stopped'));
    await expect(service.approve(S, r.id, undefined, ctx('p-1'))).rejects.toThrow('function stopped');
    const key = moneyRequestKey(S, r.id);
    store.set(invoice.entityKey, { ...invoice, status: 'cancelled' });
    store.set(key, { ...store.get(key), updatedAt: new Date(Date.now() - 11 * 60_000).toISOString() });
    await expect(service.approve(S, r.id, undefined, ctx('p-1'))).resolves.toMatchObject({ status: 'approved', resultId: INV });
    expect(invoices.update).toHaveBeenCalledTimes(1);
    expect(store.get(key)).toMatchObject({ status: 'approved' });
  });

  it('a principal who is also an accountant, approving, is the second person', async () => {
    const { service, creditNotes, id } = await asked();
    await service.approve(S, id, undefined, ctx('both-1'));
    const as = creditNotes.create.mock.calls[0][2] as any;
    expect(as.moneyRequestId).toBe(id);
    expect(as.noSecondPerson).toBeUndefined();
  });

  it('the principal declines with a reason', async () => {
    const { service, id } = await asked();
    await expect(service.decline(S, id, 'Not agreed', ctx('p-1'))).resolves.toMatchObject({ status: 'declined', declineReason: 'Not agreed' });
  });

  it('only the person who asked withdraws, and only while it waits', async () => {
    const { service, id } = await asked();
    expect(code(await failing(service.withdraw(S, id, ctx('p-1'))))).toBe(FinanceErrors.MONEY_REQUEST_NOT_REQUESTER);
    await expect(service.withdraw(S, id, ctx('acct-1'))).resolves.toMatchObject({ status: 'withdrawn' });
    expect(code(await failing(service.approve(S, id, undefined, ctx('p-1'))))).toBe(FinanceErrors.MONEY_REQUEST_NOT_PENDING);
  });
});
