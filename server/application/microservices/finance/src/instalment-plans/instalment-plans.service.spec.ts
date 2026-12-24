import { BadRequestException, NotFoundException } from '@nestjs/common';
import { InstalmentPlansService } from './instalment-plans.service';
import { createInstalmentPlanSchema } from '@aibrains/shared-types';
import { plansOf } from './plan-view';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'Accountant' } as any;
const S = 'school-1';
const STU = '11111111-1111-4111-8111-111111111111';
const inDays = (n: number) => new Date(Date.now() + 5.75 * 3600e3 + n * 86400e3).toISOString().slice(0, 10);
const parts = [{ dueDate: inDays(5), amount: 3000 }, { dueDate: inDays(35), amount: 3000 }];

function build(account: unknown = { balance: 6000, totalPaid: 700 }, stored: any[] = [], byKey: any = undefined) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (key.startsWith('INSTALMENT#') ? byKey : account)),
    putItem: jest.fn(),
    queryGSI: jest.fn(async () => ({ items: stored, hasMore: false })),
  };
  const identity: any = { getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu') };
  const audit: any = { emit: jest.fn() };
  return { service: new InstalmentPlansService(ddb, identity, audit), ddb, audit };
}

const row = (o: any) => ({ rowId: 'p1', kind: 'plan', schoolId: S, studentId: STU, createdAt: '2027-01-01T00:00:00.000Z', createdBy: 'u', totalPaidAtPlan: 0, balanceAtPlan: 6000, instalments: parts, ...o });

describe('createInstalmentPlanSchema', () => {
  it('needs 2 to 12 dated instalments for a student', () => {
    expect(createInstalmentPlanSchema.safeParse({ studentId: STU, instalments: parts }).success).toBe(true);
    expect(createInstalmentPlanSchema.safeParse({ studentId: STU, instalments: [parts[0]] }).success).toBe(false);
    expect(createInstalmentPlanSchema.safeParse({ studentId: STU, instalments: [{ dueDate: 'soon', amount: 1 }, parts[1]] }).success).toBe(false);
    expect(createInstalmentPlanSchema.safeParse({ studentId: 'x', instalments: parts }).success).toBe(false);
  });
});

describe('InstalmentPlansService.create', () => {
  it('stores an immutable plan row with the payments and balance at the time', async () => {
    const { service, ddb } = build();
    const r = await service.create(S, { studentId: STU, instalments: parts }, ctx);
    expect(ddb.putItem).toHaveBeenCalledWith({}, expect.objectContaining({
      kind: 'plan', totalPaidAtPlan: 700, balanceAtPlan: 6000, createdBy: 'u',
      gsi1sk: expect.stringMatching(new RegExp(`^INSTALMENT#${STU}#`)),
    }), 'attribute_not_exists(entityKey)');
    expect(r).toMatchObject({ state: 'active', remaining: 6000 });
  });

  it('writes a finance audit event with the plan id, count and total', async () => {
    const { service, audit } = build();
    const r = await service.create(S, { studentId: STU, instalments: parts }, ctx);
    expect(audit.emit).toHaveBeenCalledWith('finance.instalment_plan.created', { schoolId: S, studentId: STU, metadata: { planId: r.id, instalments: 2, total: 6000 } }, ctx);
  });

  it('still answers, and warns, when the school time zone cannot be read', async () => {
    const { service } = build();
    (service as any).identityClient.getTenantTimezone = jest.fn().mockRejectedValue(new Error('identity down'));
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation();
    await expect(service.list(S, STU, ctx)).resolves.toEqual({ items: [] });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('time zone unreadable'));
  });

  it('refuses a plan larger than the balance, with a reason code', async () => {
    const { service, ddb } = build({ balance: 5000, totalPaid: 0 });
    await expect(service.create(S, { studentId: STU, instalments: parts }, ctx)).rejects.toMatchObject({ response: { code: 'INSTALMENT_PLAN_TOTAL_EXCEEDS_BALANCE' } });
    expect(ddb.putItem).not.toHaveBeenCalled();
  });

  it('refuses a family that owes nothing, and a student with no account', async () => {
    await expect(build({ balance: 0, totalPaid: 0 }).service.create(S, { studentId: STU, instalments: parts }, ctx)).rejects.toBeInstanceOf(BadRequestException);
    await expect(build(null).service.create(S, { studentId: STU, instalments: parts }, ctx)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('InstalmentPlansService.cancel', () => {
  it('writes a cancel row once and is idempotent after', async () => {
    const first = build({ balance: 6000, totalPaid: 0 }, [row({})], row({}));
    await expect(first.service.cancel(S, 'p1', ctx)).resolves.toMatchObject({ id: 'p1', state: 'cancelled' });
    expect(first.ddb.putItem.mock.calls[0][1]).toMatchObject({ kind: 'plan_cancelled', planId: 'p1' });
    expect(first.audit.emit).toHaveBeenCalledWith('finance.instalment_plan.cancelled', { schoolId: S, studentId: STU, metadata: { planId: 'p1' } }, ctx);
    const again = build({ balance: 6000, totalPaid: 0 }, [row({}), row({ rowId: 'c1', kind: 'plan_cancelled', planId: 'p1', instalments: undefined, createdAt: '2027-01-02T00:00:00.000Z' })], row({}));
    await expect(again.service.cancel(S, 'p1', ctx)).resolves.toMatchObject({ state: 'cancelled' });
    expect(again.ddb.putItem).not.toHaveBeenCalled();
    expect(again.audit.emit).not.toHaveBeenCalled();
  });

  it('refuses a plan that is not in this school or does not exist', async () => {
    await expect(build({ balance: 1, totalPaid: 0 }, [], undefined).service.cancel(S, 'p1', ctx)).rejects.toBeInstanceOf(NotFoundException);
    await expect(build({ balance: 1, totalPaid: 0 }, [], row({ schoolId: 'other' })).service.cancel(S, 'p1', ctx)).rejects.toBeInstanceOf(NotFoundException);
    await expect(build({ balance: 1, totalPaid: 0 }, [], row({ kind: 'plan_cancelled' })).service.cancel(S, 'p1', ctx)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('plansOf', () => {
  const today = inDays(0);
  it('only the newest uncancelled plan is live; older ones are superseded', () => {
    const rows: any[] = [row({ rowId: 'a', createdAt: '2027-01-01T00:00:00.000Z' }), row({ rowId: 'b', createdAt: '2027-01-03T00:00:00.000Z' })];
    expect(plansOf(rows, 0, today).map((p) => [p.id, p.state])).toEqual([['b', 'active'], ['a', 'superseded']]);
  });
  it('cancelling the newest makes no plan live: the older one stays superseded', () => {
    const rows: any[] = [
      row({ rowId: 'a', createdAt: '2027-01-01T00:00:00.000Z' }),
      row({ rowId: 'b', createdAt: '2027-01-03T00:00:00.000Z' }),
      row({ rowId: 'c', kind: 'plan_cancelled', planId: 'b', instalments: undefined, createdAt: '2027-01-04T00:00:00.000Z' }),
    ];
    const v = plansOf(rows, 0, today);
    expect(v.find((p) => p.id === 'b')).toMatchObject({ state: 'cancelled', cancelledAt: '2027-01-04T00:00:00.000Z' });
    expect(v.find((p) => p.id === 'a')!.state).toBe('active');
  });
  it('derives the live plan state from payments since the plan', () => {
    const late = [row({ instalments: [{ dueDate: '2000-01-02', amount: 100 }, { dueDate: '2099-02-02', amount: 100 }] })] as any[];
    expect(plansOf(late, 0, today)[0].state).toBe('broken');
    expect(plansOf(late, 100, today)[0].state).toBe('active');
    expect(plansOf(late, 200, today)[0].state).toBe('completed');
  });
});

describe('InstalmentPlansService.agree (#2357)', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: { 'finMoneyApprovals@tenant:t': 'on' } }); });
  afterEach(() => { if (saved === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved; });

  const waitingRow = row({ needsAgreement: true });
  function agreeing(roles: string[], linked: string[] = []) {
    const b = build({ balance: 6000, totalPaid: 0 }, [waitingRow], waitingRow);
    Object.assign((b.service as any).identityClient, {
      getSchoolRoles: jest.fn().mockResolvedValue(roles),
      getLinkedStudentIds: jest.fn().mockResolvedValue(linked),
    });
    return b;
  }

  it('a waiting plan is not live and does not replace the live one', () => {
    const live = row({ rowId: 'p0', createdAt: '2026-12-01T00:00:00.000Z' });
    const views = plansOf([live, waitingRow], 0, inDays(0));
    expect(views.map((v) => [v.id, v.state])).toEqual([['p1', 'awaiting_family'], ['p0', 'active']]);
  });

  it("the student's parent agrees and the plan starts", async () => {
    const { service, ddb, audit } = agreeing(['Parent'], [STU]);
    const r = await service.agree(S, 'p1', {}, ctx);
    expect(r).toMatchObject({ state: 'active', agreedVia: 'family', agreedBy: 'u' });
    expect(ddb.putItem).toHaveBeenCalledWith({}, expect.objectContaining({ kind: 'plan_agreed', planId: 'p1', agreedVia: 'family' }), 'attribute_not_exists(entityKey)');
    expect(audit.emit).toHaveBeenCalledWith('finance.instalment_plan.agreed', expect.objectContaining({ metadata: { planId: 'p1', agreedVia: 'family' } }), ctx);
  });

  it('the accountant records an agreement given at the office', async () => {
    const { service } = agreeing(['Accountant']);
    await expect(service.agree(S, 'p1', { note: 'Signed at the office' }, ctx)).resolves.toMatchObject({ state: 'active', agreedVia: 'recorded' });
  });

  it("another family's parent, a student and a vice principal cannot agree", async () => {
    for (const [roles, linked] of [[['Parent'], ['someone-else']], [['Student'], [STU]], [['VicePrincipal'], []]] as const) {
      const { service, ddb } = agreeing([...roles], [...linked]);
      await expect(service.agree(S, 'p1', {}, ctx)).rejects.toMatchObject({ response: { code: 'MONEY_ACTION_NOT_ALLOWED' } });
      expect(ddb.putItem).not.toHaveBeenCalled();
    }
  });

  it('a plan that is not waiting cannot be agreed again', async () => {
    const plain = row({});
    const b = build({ balance: 6000, totalPaid: 0 }, [plain], plain);
    Object.assign((b.service as any).identityClient, { getSchoolRoles: jest.fn().mockResolvedValue(['Accountant']) });
    await expect(b.service.agree(S, 'p1', {}, ctx)).rejects.toMatchObject({ response: { code: 'INSTALMENT_PLAN_NOT_AWAITING_FAMILY' } });
  });
});

describe('InstalmentPlansService.waitingForFamily (#2357)', () => {
  const live = row({ rowId: 'p0', createdAt: '2026-12-01T00:00:00.000Z' });
  const waitingRow = row({ needsAgreement: true });
  function reading(roles: string[], linked: string[] = []) {
    const b = build({ balance: 6000, totalPaid: 0 }, [live, waitingRow], waitingRow);
    Object.assign((b.service as any).identityClient, {
      getSchoolRoles: jest.fn().mockResolvedValue(roles),
      getLinkedStudentIds: jest.fn().mockResolvedValue(linked),
    });
    return b;
  }

  it("the student's parent sees only the plan waiting for them, with its parts", async () => {
    const { items } = await reading(['Parent'], [STU]).service.waitingForFamily(S, STU, ctx);
    expect(items.map((p) => [p.id, p.state])).toEqual([['p1', 'awaiting_family']]);
    expect(items[0].instalments.length).toBeGreaterThan(0);
  });

  it('finance staff can read it too', async () => {
    await expect(reading(['Accountant']).service.waitingForFamily(S, STU, ctx)).resolves.toMatchObject({ items: [{ id: 'p1' }] });
  });

  it("another family's parent, a student and a vice principal cannot", async () => {
    for (const [roles, linked] of [[['Parent'], ['someone-else']], [['Student'], [STU]], [['VicePrincipal'], []]] as const) {
      await expect(reading([...roles], [...linked]).service.waitingForFamily(S, STU, ctx))
        .rejects.toMatchObject({ response: { code: 'MONEY_ACTION_NOT_ALLOWED' } });
    }
  });
});
