/**
 * #2358 — PUT counter-methods through its declared guards: the switch, the
 * billing:manage permission and the editor roles.
 */
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { createAccessHarness, routesOf, SCHOOL, TENANT, type SchoolRole } from '../../../../test/finance-access-harness';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { CounterMethodsEditorGuard } from './counter-methods-editor.guard';
import { PaymentGatewaysController } from './payment-gateways.controller';

type Class = new (...args: any[]) => any;
const saved = process.env.CORE_FLAGS_JSON;
const switchOn = (on: boolean) => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: on ? { [`finCounterMethods@tenant:${TENANT}`]: 'on' } : {} });
};
afterEach(() => {
  if (saved === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved;
});

const save = routesOf(PaymentGatewaysController).find((r) => r.name === 'saveCounterMethods')!;
const guardsOf = (target: object): Class[] => Reflect.getMetadata(GUARDS_METADATA, target) ?? [];

async function call(roles: SchoolRole[] | 'TenantAdmin') {
  const guards = new Map<Class, (reflector: any, identity: any) => any>([
    [FinanceStaffGuard, (_r, identity) => new FinanceStaffGuard(identity)],
    [CounterMethodsEditorGuard, (_r, identity) => new CounterMethodsEditorGuard(identity)],
  ]);
  for (const cls of [...guardsOf(PaymentGatewaysController), ...guardsOf(save.handler)]) {
    if (cls.name !== 'JwtAuthGuard' && cls !== PermissionGuard && !guards.has(cls)) guards.set(cls, () => new cls());
  }
  const h = createAccessHarness({ service: 'finance', guards, includeClassGuards: true });
  const user = roles === 'TenantAdmin' ? h.tenantAdmin() : await h.user('u-1', roles);
  return h.call(user, { controller: PaymentGatewaysController, handler: save.handler, params: { schoolId: SCHOOL } }, async () => undefined);
}

describe('PUT payment-gateways/counter-methods', () => {
  it.each([[['VicePrincipal']], [['Teacher']], [['Parent']]] as Array<[SchoolRole[]]>)('%j is refused', async (roles) => {
    switchOn(true);
    expect(await call(roles)).toMatchObject({ allowed: false, status: 403 });
  });

  // The role defaults already deny a vice principal billing:manage, so only the
  // declaration shows that the editor guard is still on the route.
  it('declares the editor guard', () => {
    expect(guardsOf(save.handler)).toContain(CounterMethodsEditorGuard);
  });

  it.each([[['Principal']], [['Accountant']], ['TenantAdmin']] as Array<[SchoolRole[] | 'TenantAdmin']>)('%j saves', async (roles) => {
    switchOn(true);
    expect(await call(roles)).toEqual({ allowed: true });
  });

  it('with the switch off even the principal gets 404', async () => {
    switchOn(false);
    expect(await call(['Principal'])).toEqual({ allowed: false, status: 404, code: 'FEATURE_DISABLED' });
  });
});
