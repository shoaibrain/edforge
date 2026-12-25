/**
 * #2357 — owner rule (17 Dec), while `finMoneyApprovals` is on: only the
 * school's principal approves anything that lowers what a family owes or
 * reverses a payment. The admin and the accountant ask; nobody approves their
 * own request; a vice principal has no money job; a same-day
 * payment void before the day's close stays direct for admin, accountant and
 * principal.
 */

import { Logger } from '@nestjs/common';
import { RefundsService } from '../refunds/refunds.service';
import { PaymentsService } from '../payments/payments.service';
import { InvoicesService } from '../invoices/invoices.service';
import { StudentAccountsService } from '../student-accounts/student-accounts.service';
import { CreditNotesService } from '../credit-notes/credit-notes.service';
import { InstalmentPlansService } from '../instalment-plans/instalment-plans.service';
import { ApprovalsService } from '../approvals/approvals.service';
import { DiscountRulesService } from '../discount-rules/discount-rules.service';
import { assertConcessionApprover } from '../common/utils/concession-approver';
import { EntityKeyBuilder } from '../common/entities/base.entity';
import { FinanceErrors } from '../common/errors/finance-errors';

const T = 'tenant-1';
const S = 'school-1';
const STU = '11111111-1111-4111-8111-111111111111';
const saved = process.env.CORE_FLAGS_JSON;
const rulesOn = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: { [`finMoneyApprovals@tenant:${T}`]: 'on' } }); };
const rulesOff = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} }); };

const ctx = (userId: string, role = 'SchoolStaff') => ({ tenantId: T, userId, jwtToken: 'jwt', email: 'e', role }) as any;
const identity = (roles: string[]) => ({
  getSchoolRoles: jest.fn().mockResolvedValue(roles),
  getTenantTimezone: jest.fn().mockResolvedValue('UTC'),
  getTenantCurrency: jest.fn().mockResolvedValue('NPR'),
  getStudentInfo: jest.fn(async (studentId: string, c: { schoolId?: string }) => ({ studentId, schoolId: c.schoolId })),
  checkPermission: jest.fn().mockResolvedValue({ allowed: true }),
});
const code = (err: any) => err?.response?.code ?? err?.getResponse?.()?.code;
const failing = async (p: Promise<unknown>) => p.then(() => undefined, (e) => e);
const MONEY_CODES = new Set<string>([
  FinanceErrors.MONEY_APPROVAL_REQUIRED, FinanceErrors.MONEY_ACTION_NOT_ALLOWED,
  FinanceErrors.APPROVER_REQUIRED, FinanceErrors.SELF_APPROVAL,
]);
const passedGate = (err: unknown) => !MONEY_CODES.has(code(err));

beforeEach(() => {
  rulesOn();
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
  if (saved === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved;
});

// ---------------------------------------------------------------- refunds

function refunds(roles: string[], status = 'pending_approval') {
  const request = {
    tenantId: T, entityKey: EntityKeyBuilder.refundRequest(S, 'refund-1'), refundId: 'refund-1', paymentId: 'pay-1',
    invoiceId: 'inv-1', studentId: STU, schoolId: S, amount: 1000, currency: 'NPR', reason: 'overcharged',
    requestedBy: 'asker-1', status, requestedAt: '2026-12-01T00:00:00Z', version: 1,
  };
  const payment = { paymentId: 'pay-1', invoiceId: 'inv-1', amount: 5000, currency: 'NPR', studentId: STU, refunds: [], applications: [{ targetType: 'invoice', invoiceId: 'inv-1', amount: 5000 }] };
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 't',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key === request.entityKey ? request : payment)),
    queryGSI: jest.fn(async () => ({ items: [], hasMore: false })),
    putItemWithAudit: jest.fn(),
    updateItemWithAudit: jest.fn(async (..._a: any[]) => ({ ...request, status: 'approved' })),
  };
  const id = identity(roles);
  return { service: new RefundsService(ddb as any, { refund: jest.fn() } as any, id as any), ddb };
}

describe('refund requests', () => {
  it('an accountant cannot approve a refund request', async () => {
    const { service, ddb } = refunds(['Accountant']);
    expect(code(await failing(service.approve(S, 'refund-1', ctx('acct-2'))))).toBe(FinanceErrors.APPROVER_REQUIRED);
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('a tenant admin without any school role approves', async () => {
    const { service } = refunds([]);
    await expect(service.approve(S, 'refund-1', ctx('admin-1', 'TenantAdmin'))).resolves.toMatchObject({ status: 'approved' });
  });

  it('a tenant admin approves their own request, and it is recorded as done without a second person', async () => {
    const { service } = refunds([]);
    const admin = ctx('asker-1', 'TenantAdmin');
    await expect(service.approve(S, 'refund-1', admin)).resolves.toMatchObject({ status: 'approved' });
    expect(admin.noSecondPerson).toBe(true);
  });

  it('the principal approves; a principal who asked cannot approve their own', async () => {
    const { service } = refunds(['Principal']);
    await expect(service.approve(S, 'refund-1', ctx('principal-1'))).resolves.toMatchObject({ status: 'approved' });
    expect(code(await failing(service.approve(S, 'refund-1', ctx('asker-1'))))).toBe(FinanceErrors.SELF_APPROVAL);
  });

  it('only the principal declines; the accountant cannot', async () => {
    const { service, ddb } = refunds(['Accountant']);
    expect(code(await failing(service.reject(S, 'refund-1', 'no', ctx('asker-1'))))).toBe(FinanceErrors.APPROVER_REQUIRED);
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it('the person who asked withdraws it; nobody else can', async () => {
    const { service, ddb } = refunds(['Accountant']);
    ddb.updateItemWithAudit.mockResolvedValue({ status: 'withdrawn' } as any);
    await expect(service.withdraw(S, 'refund-1', ctx('asker-1'))).resolves.toMatchObject({ status: 'withdrawn' });
    expect((ddb.updateItemWithAudit.mock.calls[0][4] as any)[':newStatus']).toBe('withdrawn');
    expect(code(await failing(service.withdraw(S, 'refund-1', ctx('someone-else'))))).toBe(FinanceErrors.MONEY_REQUEST_NOT_REQUESTER);
  });

  it('a vice principal cannot ask for a refund', async () => {
    const { service, ddb } = refunds(['VicePrincipal']);
    const dto = { paymentId: 'pay-1', invoiceId: 'inv-1', amount: 100, reason: 'x' } as any;
    expect(code(await failing(service.create(S, dto, ctx('vp-1'))))).toBe(FinanceErrors.MONEY_ACTION_NOT_ALLOWED);
    expect(ddb.putItemWithAudit).not.toHaveBeenCalled();
  });

  it('a vice principal cannot pay out an approved refund', async () => {
    const { service } = refunds(['VicePrincipal'], 'approved');
    expect(code(await failing(service.complete(S, 'refund-1', ctx('vp-1'))))).toBe(FinanceErrors.MONEY_ACTION_NOT_ALLOWED);
  });

  it('while the switch is off, today’s rules stand (another finance user approves)', async () => {
    rulesOff();
    const { service } = refunds(['Accountant']);
    await expect(service.approve(S, 'refund-1', ctx('acct-2'))).resolves.toMatchObject({ status: 'approved' });
  });
});

// ---------------------------------------------------------------- payments

const TODAY = new Date().toISOString().slice(0, 10);
const YESTERDAY = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

function payments(roles: string[], paidDay = TODAY, drawerClosed = false, gateway = 'cash') {
  const existing = {
    tenantId: T, entityKey: EntityKeyBuilder.payment(S, 'pay-1'), paymentId: 'pay-1', schoolId: S, studentId: STU,
    amount: 5000, currency: 'NPR', gateway, status: 'completed', applications: [], refunds: [],
    paidAt: `${paidDay}T00:30:00.000Z`, createdAt: `${paidDay}T00:30:00.000Z`, createdBy: 'cashier-1', version: 2,
  };
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 't',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => {
      if (key === existing.entityKey) return existing;
      if (key.startsWith('DRAWER_CLOSE#')) return drawerClosed && key === `DRAWER_CLOSE#${S}#${paidDay}#cashier-1` ? { entityKey: key } : null;
      return null;
    }),

    queryGSI: jest.fn(async () => ({ items: [], hasMore: false })),
  };
  const service = Object.create(PaymentsService.prototype) as PaymentsService;
  Object.assign(service, { dynamoDBClient: ddb, identityClient: identity(roles), logger: new Logger('t') });
  const voided = jest.spyOn(service as any, 'voidAtomically').mockResolvedValue({ status: 'cancelled' });
  const refunded = jest.spyOn(service, 'refund').mockResolvedValue({ status: 'refunded' } as any);
  return { service, voided, refunded };
}

describe('payment voids', () => {
  it.each([['Accountant'], ['Principal']])('%s voids a payment from today, before the day closes, directly', async (role) => {
    const { service, voided } = payments([role]);
    await service.voidPayment(S, 'pay-1', 'keyed twice', ctx('u-1'));
    expect(voided).toHaveBeenCalled();
  });

  it('a tenant admin voids a payment from today directly', async () => {
    const { service, voided } = payments([]);
    await service.voidPayment(S, 'pay-1', 'keyed twice', ctx('admin-1', 'TenantAdmin'));
    expect(voided).toHaveBeenCalled();
  });

  it('an accountant cannot void a payment from an earlier day; they ask', async () => {
    const { service, voided } = payments(['Accountant'], YESTERDAY);
    const err = await failing(service.voidPayment(S, 'pay-1', 'late', ctx('acct-1')));
    expect(code(err)).toBe(FinanceErrors.MONEY_APPROVAL_REQUIRED);
    expect((err as any).response.params).toMatchObject({ kind: 'payment_void', ask: 'money-requests' });
    expect(voided).not.toHaveBeenCalled();
  });

  it("an accountant cannot void today's payment once the cashier closed the day", async () => {
    const { service, voided } = payments(['Accountant'], TODAY, true);
    expect(code(await failing(service.voidPayment(S, 'pay-1', 'late', ctx('acct-1'))))).toBe(FinanceErrors.MONEY_APPROVAL_REQUIRED);
    expect(voided).not.toHaveBeenCalled();
  });

  it('the principal voids a payment from an earlier day directly', async () => {
    const { service, voided } = payments(['Principal'], YESTERDAY);
    await service.voidPayment(S, 'pay-1', 'late', ctx('p-1'));
    expect(voided).toHaveBeenCalled();
  });

  it('a vice principal cannot void any payment', async () => {
    const { service, voided } = payments(['VicePrincipal']);
    expect(code(await failing(service.voidPayment(S, 'pay-1', 'x', ctx('vp-1'))))).toBe(FinanceErrors.MONEY_ACTION_NOT_ALLOWED);
    expect(voided).not.toHaveBeenCalled();
  });

  it('the direct refund route is for the principal only; the accountant is told to ask', async () => {
    const { service, refunded } = payments(['Accountant']);
    const dto = { amount: 100, reason: 'x', idempotencyKey: '11111111-1111-4111-8111-111111111111' } as any;
    const err = await failing(service.refundDirectly(S, 'pay-1', dto, ctx('acct-1')));
    expect(code(err)).toBe(FinanceErrors.MONEY_APPROVAL_REQUIRED);
    expect((err as any).response.params).toMatchObject({ kind: 'refund', ask: 'refunds' });
    expect(refunded).not.toHaveBeenCalled();
    const principal = payments(['Principal']);
    await principal.service.refundDirectly(S, 'pay-1', dto, ctx('p-1'));
    expect(principal.refunded).toHaveBeenCalled();
  });
});

describe('bounced cheques', () => {
  const bounce = { outcome: 'bounced', reason: 'Returned by the bank' } as any;
  const cheque = (roles: string[], day = TODAY, closed = false) => payments(roles, day, closed, 'cheque');

  it('an accountant marks a cheque from the open day bounced directly, with the reason', async () => {
    const { service, voided } = cheque(['Accountant']);
    await service.setChequeClearance(S, 'pay-1', bounce, ctx('acct-1'));
    expect(voided).toHaveBeenCalledWith(S, expect.anything(), expect.anything(), expect.anything(), 'Returned by the bank', expect.anything(), true);
  });

  it('a cheque from a closed day needs the principal: the accountant is told to ask', async () => {
    for (const [day, closed] of [[YESTERDAY, false], [TODAY, true]] as const) {
      const { service, voided } = cheque(['Accountant'], day, closed);
      const err = await failing(service.setChequeClearance(S, 'pay-1', bounce, ctx('acct-1')));
      expect(code(err)).toBe(FinanceErrors.MONEY_APPROVAL_REQUIRED);
      expect((err as any).response.params).toMatchObject({ kind: 'cheque_bounce', ask: 'money-requests' });
      expect(voided).not.toHaveBeenCalled();
    }
  });

  it('the principal marks a cheque from a closed day bounced; a vice principal never does', async () => {
    const principal = cheque(['Principal'], YESTERDAY);
    await principal.service.setChequeClearance(S, 'pay-1', bounce, ctx('p-1'));
    expect(principal.voided).toHaveBeenCalled();
    const vp = cheque(['VicePrincipal']);
    expect(code(await failing(vp.service.setChequeClearance(S, 'pay-1', bounce, ctx('vp-1'))))).toBe(FinanceErrors.MONEY_ACTION_NOT_ALLOWED);
    expect(vp.voided).not.toHaveBeenCalled();
  });

  it('while the switch is off, today\'s rule stands', async () => {
    rulesOff();
    const { service, voided } = cheque(['Accountant'], YESTERDAY);
    await service.setChequeClearance(S, 'pay-1', bounce, ctx('acct-1'));
    expect(voided).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- invoices

function invoices(status: string, roles: string[]) {
  const key = `INVOICE#${S}#inv-1`;
  const invoice = {
    tenantId: T, entityKey: key, invoiceId: 'inv-1', invoiceNumber: 'INV-1', studentId: STU, schoolId: S, status,
    grandTotal: 4000, amountPaid: 0, amountDue: 4000, dueDate: '2099-10-15', version: 5, lineItems: [],
  };
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: jest.fn().mockReturnValue('t'),
    getItem: jest.fn(async (_c: unknown, _t: string, k: string) => (k === key ? invoice : null)),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    updateItem: jest.fn().mockResolvedValue({ Attributes: invoice }),
  };
  const id = identity(roles);
  const accounts = new StudentAccountsService(ddb as any, id as any);
  const service = new InvoicesService(
    ddb as any, { publishInvoiceStatusChanged: jest.fn().mockResolvedValue(undefined) } as any,
    id as any, {} as any, {} as any, {} as any, accounts, {} as any,
  );
  return { service, ddb };
}
const cancel = { status: 'cancelled', reason: 'billed in error' } as any;

describe('invoice voids', () => {
  it.each([['Accountant'], ['VicePrincipal']])('%s cannot void an issued invoice', async (role) => {
    const { service, ddb } = invoices('issued', [role]);
    const err = await failing(service.update(S, 'inv-1', cancel, ctx('u-1')));
    expect(code(err)).toBe(role === 'Accountant' ? FinanceErrors.MONEY_APPROVAL_REQUIRED : FinanceErrors.MONEY_ACTION_NOT_ALLOWED);
    expect(ddb.transactWrite).not.toHaveBeenCalled();
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it('a tenant admin voids an issued invoice directly', async () => {
    const { service } = invoices('issued', []);
    expect(passedGate(await failing(service.update(S, 'inv-1', cancel, ctx('admin-1', 'TenantAdmin'))))).toBe(true);
  });

  it('the principal voids an issued invoice directly', async () => {
    const { service } = invoices('issued', ['Principal']);
    expect(passedGate(await failing(service.update(S, 'inv-1', cancel, ctx('p-1'))))).toBe(true);
  });

  it('an accountant still cancels a draft, which nobody owes yet', async () => {
    const { service } = invoices('draft', ['Accountant']);
    expect(passedGate(await failing(service.update(S, 'inv-1', cancel, ctx('acct-1'))))).toBe(true);
  });
});

// ---------------------------------------------------------------- credit notes

function creditNotes(roles: string[]) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue({ accountId: 'acc-1', studentId: STU }),
    putItemWithAudit: jest.fn().mockResolvedValue(undefined),
    getTableName: jest.fn().mockReturnValue('t'),
  };
  return { service: new CreditNotesService(ddb as any, {} as any, identity(roles) as any, {} as any), ddb };
}
const note = { studentId: STU, amount: 500, type: 'scholarship', description: 'Merit', effectiveDate: '2026-12-01' } as any;

describe('credit notes', () => {
  it('a tenant admin issues a credit note directly, recorded as done without a second person', async () => {
    const { service, ddb } = creditNotes([]);
    await service.create(S, note, ctx('admin-1', 'TenantAdmin'));
    expect(ddb.putItemWithAudit.mock.calls[0][2].Put.Item).toMatchObject({ noSecondPerson: true });
  });

  it('an accountant is told to ask, a vice principal has no path', async () => {
    expect(code(await failing(creditNotes(['Accountant']).service.create(S, note, ctx('a-1'))))).toBe(FinanceErrors.MONEY_APPROVAL_REQUIRED);
    expect(code(await failing(creditNotes(['VicePrincipal']).service.create(S, note, ctx('vp-1'))))).toBe(FinanceErrors.MONEY_ACTION_NOT_ALLOWED);
  });

  it('the principal issues one directly', async () => {
    const { service, ddb } = creditNotes(['Principal']);
    await service.create(S, note, ctx('p-1'));
    expect(ddb.putItemWithAudit).toHaveBeenCalled();
  });
});

describe('one person who is both accountant and principal', () => {
  it('may act directly, and the audit row records that no second person saw it', async () => {
    const { service, ddb } = creditNotes(['Accountant', 'Principal']);
    await service.create(S, note, ctx('both-1'));
    expect(ddb.putItemWithAudit.mock.calls[0][2].Put.Item).toMatchObject({ action: 'credit_note.created', noSecondPerson: true });
  });

  it('a principal who holds no asking role leaves no such mark', async () => {
    const { service, ddb } = creditNotes(['Principal']);
    await service.create(S, note, ctx('p-1'));
    expect(ddb.putItemWithAudit.mock.calls[0][2].Put.Item.noSecondPerson).toBeUndefined();
  });

  it('a payment plan made directly carries the mark on its audit event', async () => {
    const plans = (roles: string[]) => {
      const ddb = {
        getClient: jest.fn().mockResolvedValue({}),
        getItem: jest.fn().mockResolvedValue({ balance: 6000, totalPaid: 0 }),
        putItem: jest.fn().mockResolvedValue(undefined),
      };
      const audit = { emit: jest.fn().mockResolvedValue(undefined) };
      const service = new InstalmentPlansService(ddb as any, identity(roles) as any, audit as any);
      return { service, audit };
    };
    const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const plan = { studentId: STU, instalments: [{ dueDate: inDays(5), amount: 3000 }, { dueDate: inDays(35), amount: 3000 }] } as any;
    const both = plans(['Accountant', 'Principal']);
    await both.service.create(S, plan, ctx('both-1'));
    expect(both.audit.emit.mock.calls[0][1].metadata).toMatchObject({ noSecondPerson: true });
    const alone = plans(['Principal']);
    await alone.service.create(S, plan, ctx('p-1'));
    expect(alone.audit.emit.mock.calls[0][1].metadata.noSecondPerson).toBeUndefined();
  });

  it("carrying out someone else's approved request leaves no mark, even for one person in both roles", async () => {
    const { service, ddb } = creditNotes(['Accountant', 'Principal']);
    await service.create(S, note, { ...ctx('both-1'), moneyRequestId: '55555555-5555-4555-8555-555555555555' }, { creditNoteId: '55555555-5555-4555-8555-555555555555' });
    expect(ddb.putItemWithAudit.mock.calls[0][2].Put.Item).toMatchObject({ action: 'credit_note.created' });
    expect(ddb.putItemWithAudit.mock.calls[0][2].Put.Item.noSecondPerson).toBeUndefined();
  });

  it('a tenant admin who also holds Principal is marked the same way', async () => {
    const { service, ddb } = creditNotes(['Principal']);
    await service.create(S, note, ctx('admin-1', 'TenantAdmin'));
    expect(ddb.putItemWithAudit.mock.calls[0][2].Put.Item).toMatchObject({ noSecondPerson: true });
  });
});

// ---------------------------------------------------------------- discount rules

function discountRules(roles: string[], stored: Record<string, unknown> = {}) {
  const rule = {
    tenantId: T, entityKey: EntityKeyBuilder.discountRule(S, 'rule-1'), discountRuleId: 'rule-1', schoolId: S, name: 'Siblings',
    type: 'percentage', value: 10, applicableFeeTypes: ['tuition'], condition: { type: 'sibling', minSiblings: 2 },
    priority: 0, isActive: true, maxDiscountAmount: 500, version: 3, ...stored,
  };
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 't',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key === rule.entityKey ? rule : null)),
    putItemWithAudit: jest.fn().mockResolvedValue(undefined),
    updateItemWithAudit: jest.fn(async () => rule),
  };
  const id = { ...identity(roles), getStudentDirectoryBySchool: jest.fn().mockResolvedValue(new Map()) };
  const service = new DiscountRulesService(ddb as any, {} as any, id as any);
  Object.assign(service, { auditLogger: { log: jest.fn() } });
  return { service, ddb };
}
const newRule = {
  name: 'Staff children', academicYearId: '44444444-4444-4444-8444-444444444444', type: 'percentage', value: 50,
  applicableFeeTypes: ['tuition'], condition: { type: 'sibling', minSiblings: 2 }, priority: 0,
} as any;

describe('discount rules', () => {
  it('an accountant cannot create a rule; they ask. A vice principal has no path', async () => {
    const acct = discountRules(['Accountant']);
    const err = await failing(acct.service.create(S, newRule, ctx('acct-1')));
    expect(code(err)).toBe(FinanceErrors.MONEY_APPROVAL_REQUIRED);
    expect((err as any).response.params).toMatchObject({ kind: 'discount_rule', ask: 'money-requests' });
    expect(acct.ddb.putItemWithAudit).not.toHaveBeenCalled();
    expect(code(await failing(discountRules(['VicePrincipal']).service.create(S, newRule, ctx('vp-1'))))).toBe(FinanceErrors.MONEY_ACTION_NOT_ALLOWED);
  });

  it('the principal creates one directly', async () => {
    const { service, ddb } = discountRules(['Principal']);
    await service.create(S, newRule, ctx('p-1'));
    expect(ddb.putItemWithAudit).toHaveBeenCalled();
  });

  it.each([
    ['a higher value', { value: 20 }],
    ['a new type', { type: 'fixed' }],
    ['a higher cap', { maxDiscountAmount: 900 }],
    ['no cap', { maxDiscountAmount: null }],
    ['another fee type', { applicableFeeTypes: ['tuition', 'transport'] }],
    ['a new condition', { condition: { type: 'sibling', minSiblings: 3 } }],
  ])('an accountant cannot raise a rule (%s); they ask', async (_label, change) => {
    const { service, ddb } = discountRules(['Accountant']);
    expect(code(await failing(service.update(S, 'rule-1', change as any, ctx('acct-1'))))).toBe(FinanceErrors.MONEY_APPROVAL_REQUIRED);
    expect(ddb.updateItemWithAudit).not.toHaveBeenCalled();
  });

  it.each([
    ['a lower value', { value: 5 }],
    ['a lower cap', { maxDiscountAmount: 100 }],
    ['switching it off', { isActive: false }],
    ['a new name', { name: 'Sibling discount' }],
  ])('an accountant lowers a rule directly (%s)', async (_label, change) => {
    const { service, ddb } = discountRules(['Accountant']);
    await service.update(S, 'rule-1', change as any, ctx('acct-1'));
    expect(ddb.updateItemWithAudit).toHaveBeenCalled();
  });

  it('switching a rule back on needs the principal; the accountant is told to ask', async () => {
    const acct = discountRules(['Accountant'], { isActive: false });
    const err = await failing(acct.service.update(S, 'rule-1', { isActive: true } as any, ctx('acct-1')));
    expect(code(err)).toBe(FinanceErrors.MONEY_APPROVAL_REQUIRED);
    expect((err as any).response.params).toMatchObject({ kind: 'discount_rule', ask: 'money-requests' });
    expect(acct.ddb.updateItemWithAudit).not.toHaveBeenCalled();
    const principal = discountRules(['Principal'], { isActive: false });
    await principal.service.update(S, 'rule-1', { isActive: true } as any, ctx('p-1'));
    expect(principal.ddb.updateItemWithAudit).toHaveBeenCalled();
  });

  it('while the switch is off, today\'s rule stands', async () => {
    rulesOff();
    const { service, ddb } = discountRules(['Accountant']);
    await service.create(S, newRule, ctx('acct-1'));
    expect(ddb.putItemWithAudit).toHaveBeenCalled();
  });
});

describe('concessions', () => {
  it('a tenant admin approves a concession alone, and it is recorded', async () => {
    const admin = ctx('admin-1', 'TenantAdmin');
    await expect(assertConcessionApprover(identity([]), S, admin, 'write_off')).resolves.toBeUndefined();
    expect(admin.noSecondPerson).toBe(true);
  });
});

// ---------------------------------------------------------------- payment plans

const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const plan = { studentId: STU, instalments: [{ dueDate: inDays(5), amount: 3000 }, { dueDate: inDays(35), amount: 3000 }] };

function plans(roles: string[]) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async () => ({ balance: 6000, totalPaid: 0 })),
    putItem: jest.fn(),
    queryGSI: jest.fn(async () => ({ items: [], hasMore: false })),
  };
  return { service: new InstalmentPlansService(ddb, identity(roles) as any, { emit: jest.fn() } as any), ddb };
}

describe('payment plans', () => {
  it('an accountant cannot start a plan; they propose it', async () => {
    const { service, ddb } = plans(['Accountant']);
    expect(code(await failing(service.create(S, plan, ctx('u-1'))))).toBe(FinanceErrors.MONEY_APPROVAL_REQUIRED);
    expect(ddb.putItem).not.toHaveBeenCalled();
  });

  it('a vice principal has no way to start or propose a plan', async () => {
    const { service, ddb } = plans(['VicePrincipal']);
    expect(code(await failing(service.create(S, plan, ctx('vp-1'))))).toBe(FinanceErrors.MONEY_ACTION_NOT_ALLOWED);
    expect(ddb.putItem).not.toHaveBeenCalled();
  });

  it("the principal's plan waits for the family to agree before it starts", async () => {
    const { service } = plans(['Principal']);
    await expect(service.create(S, plan, ctx('p-1'))).resolves.toMatchObject({ state: 'awaiting_family' });
  });
});

// ---------------------------------------------------------------- approvals list

describe('approvals list', () => {
  it('shows a refund as approvable only to the principal, and withdrawable to the person who asked', async () => {
    const waiting = {
      entityType: 'REFUND_REQUEST', refundId: 'refund-1', schoolId: S, status: 'pending_approval', reason: 'overcharged',
      studentId: STU, paymentId: 'pay-1', amount: 1000, currency: 'NPR', requestedBy: 'asker-1', requestedAt: '2026-12-01T00:00:00Z',
    };
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, sk?: string) => ({ items: String(sk ?? '').startsWith('REFUND') ? [waiting] : [], hasMore: false })),
    };
    const accountant = await new ApprovalsService(ddb as any, identity(['Accountant']) as any).waiting(S, ctx('asker-1'));
    expect(accountant.items[0]).toMatchObject({ kind: 'refund', canApprove: false, canDecline: false, canWithdraw: true });
    const principal = await new ApprovalsService(ddb as any, identity(['Principal']) as any).waiting(S, ctx('p-1'));
    expect(principal.items[0]).toMatchObject({ kind: 'refund', canApprove: true, canDecline: true, canWithdraw: false });
    expect(principal.kinds).toEqual(expect.arrayContaining(['refund', 'credit_note', 'invoice_void', 'payment_void', 'instalment_plan']));
  });

  it('lists and counts bounced-cheque and discount rule requests', async () => {
    const request = (requestId: string, kind: string) => ({
      entityType: 'MONEY_REQUEST', requestId, schoolId: S, kind, status: 'pending', reason: 'x', studentIds: [],
      amount: 0, currency: 'NPR', requestedBy: 'asker-1', requestedAt: `2026-12-01T00:00:0${requestId.length}Z`,
    });
    const requests = [request('m1', 'cheque_bounce'), request('m22', 'discount_rule'), request('m333', 'discount_rule_change'), request('m4444', 'credit_note')];
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      queryGSI: jest.fn(async (_c: unknown, _i: string, _pk: string, sk?: string) => ({ items: String(sk ?? '').startsWith('MONEY_REQUEST') ? requests : [], hasMore: false })),
    };
    const out = await new ApprovalsService(ddb as any, identity(['Principal']) as any).waiting(S, ctx('p-1'));
    expect(out.kinds).toEqual(expect.arrayContaining(['cheque_bounce', 'discount_rule', 'discount_rule_change']));
    expect(out.counts).toMatchObject({ cheque_bounce: 1, discount_rule: 1, discount_rule_change: 1, credit_note: 1 });
    expect(out.items.map((i) => i.kind)).toEqual(['cheque_bounce', 'discount_rule', 'discount_rule_change', 'credit_note']);
  });
});
