/**
 * #2364 — the credit-note reasons routes answer 404 FEATURE_DISABLED for every
 * role while `finCreditNoteReasons` is off for the tenant. With it on, finance
 * staff read them, and only a role with billing:manage saves them.
 */
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { createAccessHarness, routesOf, SCHOOL, TENANT, type SchoolRole } from '../../../../test/finance-access-harness';
import { FinanceStaffGuard } from '../common/guards/finance-staff.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { CreditNoteReasonsController } from '../credit-notes/credit-note-reasons.controller';

type Class = new (...args: any[]) => any;
const saved = process.env.CORE_FLAGS_JSON;
const switchOn = (on: boolean) => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: on ? { [`finCreditNoteReasons@tenant:${TENANT}`]: 'on' } : {} });
};
afterEach(() => {
  if (saved === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved;
});

const routes = routesOf(CreditNoteReasonsController);
const route = (name: string) => routes.find((r) => r.name === name)!;
const guardsOf = (target: object): Class[] => Reflect.getMetadata(GUARDS_METADATA, target) ?? [];

function harness() {
  const guards = new Map<Class, (reflector: any, identity: any) => any>([[FinanceStaffGuard, (_r, identity) => new FinanceStaffGuard(identity)]]);
  for (const cls of [...guardsOf(CreditNoteReasonsController), ...routes.flatMap((r) => guardsOf(r.handler))]) {
    if (cls.name !== 'JwtAuthGuard' && cls !== PermissionGuard && cls !== FinanceStaffGuard) guards.set(cls, () => new cls());
  }
  return createAccessHarness({ service: 'finance', guards, includeClassGuards: true });
}

async function call(name: string, roles: SchoolRole[] | 'TenantAdmin') {
  const h = harness();
  const user = roles === 'TenantAdmin' ? h.tenantAdmin() : await h.user('u-1', roles);
  return h.call(user, { controller: CreditNoteReasonsController, handler: route(name).handler, params: { schoolId: SCHOOL } }, async () => undefined);
}

const ALL: Array<SchoolRole[] | 'TenantAdmin'> = [['Principal'], ['Accountant'], ['VicePrincipal'], ['Teacher'], ['Parent'], ['Student'], 'TenantAdmin'];

describe('#2364 credit-note reasons routes', () => {
  it('covers list and save', () => {
    expect(routes.map((r) => r.name).sort()).toEqual(['list', 'set']);
  });

  describe.each(['list', 'set'])('%s with the switch off', (name) => {
    it.each(ALL.map((r) => [r] as const))('%j gets 404 FEATURE_DISABLED', async (roles) => {
      switchOn(false);
      expect(await call(name, roles)).toEqual({ allowed: false, status: 404, code: 'FEATURE_DISABLED' });
    });
  });

  describe('with the switch on', () => {
    beforeEach(() => switchOn(true));

    it.each([[['Principal']], [['Accountant']], ['TenantAdmin']] as Array<[SchoolRole[] | 'TenantAdmin']>)('%j reads and saves', async (roles) => {
      expect(await call('list', roles)).toEqual({ allowed: true });
      expect(await call('set', roles)).toEqual({ allowed: true });
    });

    it('a view-only role reads but cannot save', async () => {
      expect(await call('list', ['VicePrincipal'])).toEqual({ allowed: true });
      expect(await call('set', ['VicePrincipal'])).toMatchObject({ allowed: false, status: 403 });
    });

    it.each([[['Parent']], [['Teacher']], [['Student']]] as Array<[SchoolRole[]]>)('%j can neither read nor save', async (roles) => {
      expect(await call('list', roles)).toMatchObject({ allowed: false, status: 403 });
      expect(await call('set', roles)).toMatchObject({ allowed: false, status: 403 });
    });
  });
});
