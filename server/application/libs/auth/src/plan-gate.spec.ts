import { ForbiddenException } from '@nestjs/common';
import { PlanGate, PlatformPlanReader, planRefusal, type PlanStore, type PlanLifecycleState } from './plan-gate';

function bearer(tenantId: string): string {
  const seg = Buffer.from(JSON.stringify({ sub: 'u1', 'custom:tenantId': tenantId })).toString('base64');
  return `h.${seg}.s`;
}

const store = (state: PlanLifecycleState | null | Error): PlanStore & { calls: number } => ({
  calls: 0,
  async getPlan() {
    this.calls += 1;
    if (state instanceof Error) throw state;
    return state ? { lifecycleState: state } : null;
  },
});

describe('planRefusal', () => {
  it.each(['trial', 'active', 'overdue'] as const)('%s allows every request', (s) => {
    expect(planRefusal(s, 'POST', '/academics/sections')).toBeNull();
    expect(planRefusal(s, 'DELETE', '/schools/s1')).toBeNull();
  });

  it('readonly allows reads', () => {
    expect(planRefusal('readonly', 'GET', '/academics/sections?schoolId=s1')).toBeNull();
  });

  it.each([
    ['POST', '/finance/schools/s1/payments'],
    ['POST', '/finance/schools/s1/payments/manual'],
    ['POST', '/finance/schools/s1/payments/p1/void'],
    ['POST', '/finance/schools/s1/payments/p1/refund'],
    ['POST', '/schools/s1/payments/manual'],
    ['POST', '/finance/schools/s1/refunds'],
    ['POST', '/finance/schools/s1/refunds/r1/approve'],
    ['POST', '/finance/schools/s1/collection-notes'],
    ['POST', '/auth/logout'],
    ['DELETE', '/sessions/abc'],
  ])('readonly keeps %s %s open', (m, p) => {
    expect(planRefusal('readonly', m, p)).toBeNull();
  });

  it.each([
    ['POST', '/academics/sections'],
    ['PATCH', '/academics/sections/sec1'],
    ['POST', '/schools/s1/academic-sessions'],
    ['POST', '/finance/schools/s1/invoices'],
    ['POST', '/finance/schools/s1/payments/initiate'],
    ['POST', '/finance/schools/s1/credit-notes'],
    ['PATCH', '/tenants/t1'],
  ])('readonly refuses %s %s with PLAN_READ_ONLY', (m, p) => {
    expect(planRefusal('readonly', m, p)).toMatchObject({ code: 'PLAN_READ_ONLY' });
  });

  it('suspended refuses everything but sign-in upkeep, reads included', () => {
    expect(planRefusal('suspended', 'GET', '/academics/sections')).toMatchObject({ code: 'PLAN_SUSPENDED' });
    expect(planRefusal('suspended', 'POST', '/finance/schools/s1/payments')).toMatchObject({ code: 'PLAN_SUSPENDED' });
    expect(planRefusal('suspended', 'POST', '/auth/logout')).toBeNull();
    expect(planRefusal('suspended', 'GET', '/auth/me')).toBeNull();
  });

  it('never refuses service-to-service /internal/ routes, even suspended', () => {
    for (const state of ['readonly', 'suspended'] as const) {
      expect(planRefusal(state, 'POST', '/internal/webhooks/enrollment-completed')).toBeNull();
      expect(planRefusal(state, 'POST', '/finance/internal/webhooks/enrollment-completed')).toBeNull();
      expect(planRefusal(state, 'POST', '/internal/academic-years/y1/enrollments-closed')).toBeNull();
    }
    expect(planRefusal('suspended', 'POST', '/schools/s1/internal')).not.toBeNull();
    expect(planRefusal('suspended', 'POST', '/x/internal/y')).not.toBeNull();
  });

  it('does not let a prefix trick through the allowlist', () => {
    expect(planRefusal('readonly', 'POST', '/finance/schools/s1/payments/p1/void/extra')).not.toBeNull();
    expect(planRefusal('readonly', 'POST', '/evil/finance/schools/s1/payments')).not.toBeNull();
  });
});

describe('PlanGate', () => {
  const t = bearer('tenant-1');

  it('refuses a write for a read-only tenant with the PLAN_READ_ONLY code', async () => {
    const gate = new PlanGate(store('readonly'), { name: 'test' });
    await expect(gate.check(t, 'POST', '/academics/sections')).rejects.toThrow(ForbiddenException);
    await expect(gate.check(t, 'POST', '/academics/sections')).rejects.toMatchObject({ response: { code: 'PLAN_READ_ONLY' } });
    await expect(gate.check(t, 'POST', '/finance/schools/s1/payments/manual')).resolves.toBeUndefined();
  });

  it('passes a tenant with no plan row (every tenant that predates sign-up)', async () => {
    const gate = new PlanGate(store(null), { name: 'test' });
    await expect(gate.check(t, 'POST', '/academics/sections')).resolves.toBeUndefined();
  });

  it('fails open when the read fails', async () => {
    const gate = new PlanGate(store(new Error('AccessDenied')), { name: 'test' });
    await expect(gate.check(t, 'POST', '/academics/sections')).resolves.toBeUndefined();
  });

  it('passes with no bearer or an undecodable one', async () => {
    const s = store('suspended');
    const gate = new PlanGate(s, { name: 'test' });
    await expect(gate.check('', 'GET', '/x')).resolves.toBeUndefined();
    await expect(gate.check('garbage', 'GET', '/x')).resolves.toBeUndefined();
    expect(s.calls).toBe(0);
  });

  it('reads once per tenant inside the window and again after it', async () => {
    let now = 1_000;
    const s = store('trial');
    const gate = new PlanGate(s, { name: 'test', ttlMs: 60_000, now: () => now });
    await gate.check(t, 'GET', '/x');
    await gate.check(t, 'GET', '/x');
    expect(s.calls).toBe(1);
    now += 61_000;
    await gate.check(t, 'GET', '/x');
    expect(s.calls).toBe(2);
  });

  it('keys the cache by tenant', async () => {
    const s = store('trial');
    const gate = new PlanGate(s, { name: 'test' });
    await gate.check(bearer('a'), 'GET', '/x');
    await gate.check(bearer('b'), 'GET', '/x');
    expect(s.calls).toBe(2);
  });
});

describe('PlatformPlanReader', () => {
  it('gets {tenantId}/PLAN from the platform table through the caller session', async () => {
    const send = jest.fn().mockResolvedValue({ Item: { lifecycleState: 'readonly' } });
    const clientFor = jest.fn().mockResolvedValue({ send });
    const reader = new PlatformPlanReader(clientFor, { PLATFORM_TABLE_NAME: 'edforge-platform-basic' });
    await expect(reader.getPlan('t1', 'jwt')).resolves.toEqual({ lifecycleState: 'readonly', offboarding: false });
    expect(clientFor).toHaveBeenCalledWith('t1', 'jwt');
    expect(send.mock.calls[0][0].params).toMatchObject({ TableName: 'edforge-platform-basic', Key: { pk: 't1', sk: 'PLAN' } });
  });

  it('returns null when there is no row', async () => {
    const reader = new PlatformPlanReader(async () => ({ send: async () => ({}) }) as never);
    await expect(reader.getPlan('t1', 'jwt')).resolves.toBeNull();
  });

  it('#1981 reads {tenantId}/OFFBOARDING and reports an active offboarding even with no plan row', async () => {
    const send = jest.fn(async (cmd: { params: { Key: { sk: string } } }) =>
      cmd.params.Key.sk === 'OFFBOARDING' ? { Item: { state: 'exported' } } : {});
    const reader = new PlatformPlanReader(async () => ({ send }) as never);
    await expect(reader.getPlan('t1', 'jwt')).resolves.toEqual({ lifecycleState: undefined, offboarding: true });
    expect(send.mock.calls.map((c) => c[0].params.Key)).toEqual([{ pk: 't1', sk: 'PLAN' }, { pk: 't1', sk: 'OFFBOARDING' }]);
  });

  it.each(['cancelled', 'deleted'])('#1981 a %s offboarding is not active', async (state) => {
    const send = jest.fn(async (cmd: { params: { Key: { sk: string } } }) =>
      cmd.params.Key.sk === 'OFFBOARDING' ? { Item: { state } } : {});
    const reader = new PlatformPlanReader(async () => ({ send }) as never);
    await expect(reader.getPlan('t1', 'jwt')).resolves.toBeNull();
  });

  it('#1981 a failed offboarding read keeps the plan state', async () => {
    const send = jest.fn(async (cmd: { params: { Key: { sk: string } } }) => {
      if (cmd.params.Key.sk === 'OFFBOARDING') throw new Error('throttled');
      return { Item: { lifecycleState: 'readonly' } };
    });
    const reader = new PlatformPlanReader(async () => ({ send }) as never);
    await expect(reader.getPlan('t1', 'jwt')).resolves.toEqual({ lifecycleState: 'readonly', offboarding: false, offboardingReadFailed: true });
  });
});

describe('#1981 data export while read-only', () => {
  it('a read-only school may still start its own data export; an offboarding one may not (it has its offboarding archive)', () => {
    expect(planRefusal('readonly', 'POST', '/data-exports')).toBeNull();
    expect(planRefusal('readonly', 'POST', '/identity/data-exports')).toBeNull();
    expect(planRefusal('readonly', 'POST', '/data-exports/other')).toMatchObject({ code: 'PLAN_READ_ONLY' });
    expect(planRefusal('suspended', 'POST', '/data-exports')).toMatchObject({ code: 'PLAN_SUSPENDED' });
    expect(planRefusal(null, 'POST', '/data-exports', true)).toMatchObject({ code: 'PLAN_READ_ONLY' });
  });
});

describe('#1981 offboarding read-only', () => {
  it('refuses every write, fee payments included, and allows reads and sign-in upkeep', () => {
    for (const state of [null, 'trial', 'active', 'readonly'] as const) {
      expect(planRefusal(state, 'POST', '/finance/schools/s1/payments', true)).toMatchObject({ code: 'PLAN_READ_ONLY', message: expect.stringContaining('being closed') });
      expect(planRefusal(state, 'PATCH', '/students/st1', true)).toMatchObject({ code: 'PLAN_READ_ONLY' });
      expect(planRefusal(state, 'GET', '/students', true)).toBeNull();
      expect(planRefusal(state, 'POST', '/auth/logout', true)).toBeNull();
      expect(planRefusal(state, 'POST', '/academics/internal/enrollment-completed', true)).toBeNull();
    }
  });

  it('suspended still wins over offboarding', () => {
    expect(planRefusal('suspended', 'GET', '/students', true)).toMatchObject({ code: 'PLAN_SUSPENDED' });
  });

  it('the gate refuses a write for an offboarding tenant with no plan row, and caches it', async () => {
    const s = { calls: 0, async getPlan() { this.calls += 1; return { offboarding: true }; } };
    const gate = new PlanGate(s, { name: 't', now: () => 1000 });
    await expect(gate.check(bearer('t1'), 'POST', '/students')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(gate.check(bearer('t1'), 'GET', '/students')).resolves.toBeUndefined();
    expect(s.calls).toBe(1);
  });

  it('a failed offboarding read is allowed, logged and not cached', async () => {
    const s = { calls: 0, async getPlan() { this.calls += 1; return { offboarding: false, offboardingReadFailed: true }; } };
    const gate = new PlanGate(s, { name: 't', now: () => 1000 });
    const warn = jest.spyOn((gate as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => undefined);
    await expect(gate.check(bearer('t1'), 'POST', '/students')).resolves.toBeUndefined();
    await expect(gate.check(bearer('t1'), 'POST', '/students')).resolves.toBeUndefined();
    expect(s.calls).toBe(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('offboarding check failed'));
  });

  it('a failed plan read is not cached', async () => {
    const s = { calls: 0, async getPlan(): Promise<null> { this.calls += 1; throw new Error('throttled'); } };
    const gate = new PlanGate(s, { name: 't', now: () => 1000 });
    await gate.check(bearer('t1'), 'GET', '/students');
    await gate.check(bearer('t1'), 'GET', '/students');
    expect(s.calls).toBe(2);
  });

  it('only the offboarding tenant is read-only', async () => {
    const s = { async getPlan(tenantId: string) { return tenantId === 't1' ? { offboarding: true } : null; } };
    const gate = new PlanGate(s, { name: 't', now: () => 1000 });
    await expect(gate.check(bearer('t1'), 'POST', '/students')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(gate.check(bearer('t2'), 'POST', '/students')).resolves.toBeUndefined();
  });
});
