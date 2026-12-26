import { updateTransportRulesSchema } from '@aibrains/shared-types';
import { TransportKeys } from './transport-rules';
import { transportRulesKey } from './transport-school-rules';
import { TransportRulesService } from './transport-rules.service';
import { PlanChangesService } from './plan-changes.service';

const SCHOOL = 'aaaaaaaa-0000-4000-8000-000000000001';
const ROUTE = 'bbbbbbbb-0000-4000-8000-000000000001';
const STUDENT = 'dddddddd-0000-4000-8000-000000000001';
// 07:00 UTC is 12:45 in Asia/Kathmandu, the same day.
const NOW = '2027-01-05T07:00:00.000Z';
const TODAY = '2027-01-05';
const admin = { tenantId: 't', userId: 'admin', jwtToken: 'j', role: 'TenantAdmin', email: '' } as any;
const parent = { ...admin, userId: 'parent-user', role: 'Parent' };
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.response?.code ?? e.message);
const flags = (over: Record<string, string> = {}) => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadTransport: 'on', acadTransportPlanChanges: 'on', acadTransportRules: 'on', ...over } });
};

function build(rows: Record<string, any> = {}) {
  const ddb: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'academics',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
  };
  const audit: any = { commit: jest.fn(async (_c: unknown, _x: unknown, items: any[]) => {
    for (const { Put } of items) if (Put) rows[Put.Item.entityKey] = Put.Item;
    return 'committed';
  }) };
  const scope: any = { resolveScope: jest.fn().mockResolvedValue({ type: 'student', role: 'Parent', studentIds: [STUDENT] }), checkStudentInScope: jest.fn().mockResolvedValue(true) };
  const identity: any = {
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    getUserRole: jest.fn().mockResolvedValue(null),
  };
  return { rows, audit, scope, rules: new TransportRulesService(ddb, audit), plans: new PlanChangesService(ddb, scope, audit, identity, {} as any) };
}

beforeEach(() => { flags(); jest.useFakeTimers({ now: new Date(NOW), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }); });
afterEach(() => { delete process.env.CORE_FLAGS_JSON; jest.useRealTimers(); });

describe('transport rules', () => {
  it('reads every rule as not set until the school sets it', async () => {
    const { rules } = await build().rules.read(SCHOOL, admin);
    expect(Object.keys(rules)).toHaveLength(11);
    expect(Object.values(rules).every((v) => v === null)).toBe(true);
  });

  it('changes only the rules sent, and null clears one', async () => {
    const t = build();
    await t.rules.update({ schoolId: SCHOOL, rules: { busAideRequired: true, stopWaitMinutes: 2 } }, admin);
    jest.advanceTimersByTime(1000);
    const out = await t.rules.update({ schoolId: SCHOOL, rules: { stopWaitMinutes: null, afternoonChangeCutoff: '11:30' } }, admin);
    expect(out.rules).toMatchObject({ busAideRequired: true, stopWaitMinutes: null, afternoonChangeCutoff: '11:30' });
    expect(t.audit.commit.mock.calls[1][2][0].Put.ConditionExpression).toBe('updatedAt = :was');
  });

  it('lets only an organization admin change them', async () => {
    const t = build();
    expect(await code(t.rules.update({ schoolId: SCHOOL, rules: { busAideRequired: true } }, { ...admin, role: 'Principal' }))).toBe('TRANSPORT_RULES_ADMIN_ONLY');
    expect(t.audit.commit).not.toHaveBeenCalled();
  });

  it('is off until the school turns it on', async () => {
    flags({ acadTransportRules: 'off' });
    expect(await code(build().rules.read(SCHOOL, admin))).toBe('TRANSPORT_RULES_DISABLED');
  });

  it('refuses unknown rules and bad values', () => {
    const ok = (rules: object) => updateTransportRulesSchema.safeParse({ schoolId: SCHOOL, rules }).success;
    expect(ok({ requiredPapers: ['vehicle_insurance'], afternoonChangeCutoff: '09:05' })).toBe(true);
    for (const bad of [{ other: 1 }, { afternoonChangeCutoff: '24:00' }, { stopWaitMinutes: 0 }, { requiredPapers: ['photo'] }]) expect(ok(bad)).toBe(false);
  });
});

describe('the afternoon cut-off', () => {
  const rows = (cutoff?: string): Record<string, any> => ({
    [TransportKeys.assignment(SCHOOL, STUDENT)]: { routeId: ROUTE },
    [`STUDENT#${STUDENT}`]: { guardians: [{ userId: 'parent-user', relationship: 'mother', firstName: 'Ana', lastName: 'Reyes' }] },
    ...(cutoff && { [transportRulesKey(SCHOOL)]: { rules: { afternoonChangeCutoff: cutoff } } }),
  });
  const change = (over: object = {}) => ({ schoolId: SCHOOL, mutationId: 'ffffffff-0000-4000-8000-000000000001', kind: 'notRiding' as const, directions: ['from_school' as const], dates: [TODAY], ...over });
  const send = (cutoff: string | undefined, over: object = {}) => code(build(rows(cutoff)).plans.create(STUDENT, change(over) as any, parent));

  it('refuses a family’s change to today’s trip home after it', async () => {
    expect(await send('11:30')).toBe('TRANSPORT_PLAN_PAST_CUTOFF');
    expect(await send('12:45')).toBe('TRANSPORT_PLAN_PAST_CUTOFF');
  });

  it('allows it before the time, for another day, for the morning trip, and with no cut-off', async () => {
    expect(await send('14:00')).toBe('ok');
    expect(await send(undefined)).toBe('ok');
    expect(await send('11:30', { dates: ['2027-01-06'] })).toBe('ok');
    expect(await send('11:30', { directions: ['to_school'] })).toBe('ok');
    flags({ acadTransportRules: 'off' });
    expect(await send('11:30')).toBe('ok');
  });

  it('does not bind the school office', async () => {
    const t = build(rows('11:30'));
    t.scope.resolveScope.mockResolvedValue({ type: 'school', role: 'Principal' });
    expect(await code(t.plans.create(STUDENT, change() as any, { ...admin, role: 'Principal' }))).toBe('ok');
  });
});
