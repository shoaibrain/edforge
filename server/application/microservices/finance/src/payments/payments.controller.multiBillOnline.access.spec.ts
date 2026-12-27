/**
 * #2366 — initiate-multi through its declared guards and the handler, for
 * callers holding each school role and linked to these children.
 */
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { createAccessHarness, routesOf, SCHOOL, TENANT, type SchoolRole } from '../../../../test/finance-access-harness';
import { FamilyPayerGuard } from './family-payer.guard';
import { PaymentsController } from './payments.controller';

type Class = new (...args: any[]) => any;
const saved = process.env.CORE_FLAGS_JSON;
beforeEach(() => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: { [`finMultiBillPay@tenant:${TENANT}`]: 'on' } });
});
afterEach(() => {
  if (saved === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved;
});

const route = routesOf(PaymentsController).find((r) => r.name === 'initiateMultiPayment')!;
const guardsOf = (target: object): Class[] => Reflect.getMetadata(GUARDS_METADATA, target) ?? [];
const DTO = { applications: [{ invoiceId: 'inv-1', amount: 10 }, { invoiceId: 'inv-2', amount: 5 }] } as any;
const STUDENT_OF: Record<string, string> = { 'inv-1': 'stu-mine', 'inv-2': 'stu-also-mine' };

async function call(roles: SchoolRole[] | 'TenantAdmin', children = ['stu-mine', 'stu-also-mine'], archived = false) {
  const guards = new Map<Class, (reflector: any, identity: any) => any>([
    [FamilyPayerGuard, (_r, identity) => new FamilyPayerGuard(identity)],
  ]);
  for (const cls of guardsOf(route.handler)) {
    if (!guards.has(cls)) guards.set(cls, () => new cls());
  }
  const h = createAccessHarness({ service: 'finance', guards });
  const user = roles === 'TenantAdmin' ? h.tenantAdmin() : await h.user('u-1', roles);
  h.linkStudents('u-1', children);
  if (archived) jest.spyOn(h.identityClient, 'probeSchool').mockResolvedValue({ exists: true, archived: true });
  const payments: any = {
    getInvoiceForOwnershipCheck: jest.fn(async (_s: string, id: string) => ({ studentId: STUDENT_OF[id] })),
    initiateMultiPayment: jest.fn(async () => ({ paymentSessionId: 'sess-1' })),
  };
  const controller = new PaymentsController(payments, h.identityClient, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  const outcome = await h.call(
    user,
    { controller: PaymentsController, handler: route.handler, params: { schoolId: SCHOOL } },
    async (tenant, req) => controller.initiateMultiPayment(SCHOOL, DTO, tenant, req),
  );
  return { outcome, started: payments.initiateMultiPayment.mock.calls.length };
}

describe('POST payments/initiate-multi, who may start it', () => {
  const EVERY_ROLE: SchoolRole[][] = [['Parent'], ['Principal'], ['VicePrincipal'], ['Accountant'], ['Teacher'], ['Staff'], ['Principal', 'Parent'], ['Teacher', 'Parent']];

  it.each(EVERY_ROLE.map((r) => [r] as const))('%j pays for their own children', async (roles) => {
    await expect(call(roles)).resolves.toEqual({ outcome: { allowed: true }, started: 1 });
  });

  it.each(EVERY_ROLE.map((r) => [r] as const))('%j cannot pay a bill of a child that is not theirs', async (roles) => {
    for (const children of [[], ['stu-mine']]) {
      const { outcome, started } = await call(roles, children);
      expect(outcome).toMatchObject({ allowed: false, status: 403 });
      expect(started).toBe(0);
    }
  });

  it('a student cannot pay, even for their own record', async () => {
    const { outcome, started } = await call(['Student']);
    expect(outcome).toMatchObject({ allowed: false, status: 403, code: 'FINANCE_FAMILY_PAYER_REQUIRED' });
    expect(started).toBe(0);
  });

  it('TenantAdmin is not refused by a role rule', async () => {
    await expect(call('TenantAdmin', [])).resolves.toEqual({ outcome: { allowed: true }, started: 1 });
  });

  it.each([[['Parent']], ['TenantAdmin']] as Array<[SchoolRole[] | 'TenantAdmin']>)('an archived school refuses %j with 409', async (roles) => {
    const { outcome, started } = await call(roles, undefined, true);
    expect(outcome).toMatchObject({ allowed: false, status: 409, code: 'SCHOOL_ARCHIVED' });
    expect(started).toBe(0);
  });
});
