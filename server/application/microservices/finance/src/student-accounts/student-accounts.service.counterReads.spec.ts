/** #2673 — the counter's owed list by last name, the section letter, and card payments. */

import { recordManualPaymentSchema } from '@aibrains/shared-types';
import { StudentAccountsService } from './student-accounts.service';
import { PaymentsService } from '../payments/payments.service';
import { paymentEntityToDto } from '../common/mappers/payment.mapper';
import { FinanceErrors } from '../common/errors/finance-errors';

const ctx = { tenantId: 't', userId: 'u', role: 'TenantAdmin', jwtToken: 'j' } as any;
const S = 'school-a';
const saved = process.env.CORE_FLAGS_JSON;
const pageReads = (on: boolean) => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: on ? { 'finPageReads@tenant:t': 'on' } : {} });
};
afterAll(() => { process.env.CORE_FLAGS_JSON = saved; });

function build(sections: Map<string, string> | null = new Map([['a', 'B'], ['b', 'A']])) {
  const accounts = ['a', 'b', 'c'].map((studentId) => ({
    studentId, schoolId: S, accountId: `acc-${studentId}`, studentName: studentId, balance: studentId === 'c' ? 0 : 100, totalPaid: 0, lastPaymentDate: null,
  }));
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn(async (_c: any, _i: string, _pk: string, prefix: string) => (prefix === 'BILLING_ACCOUNT' ? { items: accounts } : { items: [] })),
  };
  const identity: any = {
    getStudentDirectoryBySchool: jest.fn().mockResolvedValue(new Map([
      ['a', { fullName: 'Aaron Van Dyke' }],
      ['b', { fullName: 'Zoe Adams' }],
      ['c', { fullName: 'Carl Brown' }],
    ])),
    getStudentLastNames: jest.fn().mockResolvedValue(new Map([['a', 'Van Dyke'], ['b', 'Adams'], ['c', 'Brown']])),
    getTenantTimezone: jest.fn().mockResolvedValue('UTC'),
    listFamilies: jest.fn().mockResolvedValue([]),
    getStudentClassSections: jest.fn().mockResolvedValue(sections),
  };
  return { service: new StudentAccountsService(ddb, identity), identity };
}

describe('counter reads (#2673)', () => {
  it('lists who owes by last name, not first', async () => {
    pageReads(true);
    const { service } = build();
    const r = await service.list(S, ctx, { hasOutstandingBalance: true, sort: 'lastName' });
    expect(r.items.map((a) => a.studentId)).toEqual(['b', 'a']);
  });

  it('adds the section letter for the year asked', async () => {
    pageReads(true);
    const { service, identity } = build();
    const r = await service.list(S, ctx, { hasOutstandingBalance: true, sort: 'lastName', classSectionYear: 'year-1' });
    expect(r.items.map((a) => a.classSection)).toEqual(['A', 'B']);
    expect(identity.getStudentClassSections).toHaveBeenCalledWith(S, 'year-1', ctx);
  });

  it('leaves the letter out when the sections cannot be read', async () => {
    pageReads(true);
    const { service } = build(null);
    const r = await service.list(S, ctx, { sort: 'name', classSectionYear: 'year-1' });
    expect(r.items.length).toBe(3);
    expect(r.items.some((a) => 'classSection' in a)).toBe(false);
  });

  it('with the switch off, refuses the new sort and reads no sections', async () => {
    pageReads(false);
    const { service, identity } = build();
    await expect(service.list(S, ctx, { sort: 'lastName' })).rejects.toMatchObject({ status: 400 });
    await service.list(S, ctx, { sort: 'name', classSectionYear: 'year-1' });
    expect(identity.getStudentClassSections).not.toHaveBeenCalled();
  });

  it('takes a card payment, and paidWith only with a card', () => {
    const base = { invoiceId: '11111111-1111-4111-8111-111111111111', amount: 10 };
    expect(recordManualPaymentSchema.safeParse({ ...base, gateway: 'card', paidWith: 'phone_wallet' }).success).toBe(true);
    expect(recordManualPaymentSchema.safeParse({ ...base, gateway: 'card' }).success).toBe(true);
    expect(recordManualPaymentSchema.safeParse({ ...base, gateway: 'cash', paidWith: 'card' }).success).toBe(false);
  });

  it('with the switch off, a card payment is refused before anything is read', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: {} });
    const ddb = { getClient: jest.fn().mockResolvedValue({}), getItem: jest.fn(), transactWrite: jest.fn() };
    const service = new PaymentsService(ddb as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    await expect(
      service.recordManualPayment(S, { invoiceId: 'inv-1', amount: 10, gateway: 'card' } as any, ctx),
    ).rejects.toMatchObject({ response: { code: FinanceErrors.FEATURE_DISABLED, params: { flag: 'finCounterCard' } } });
    expect(ddb.getItem).not.toHaveBeenCalled();
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('returns how a card payment was made with the payment', () => {
    const entity = { paymentId: 'p', gateway: 'card', refunds: [], metadata: { paidWith: 'phone_wallet' } };
    expect(paymentEntityToDto(entity as any)).toMatchObject({ gateway: 'card', paidWith: 'phone_wallet' });
  });
});
