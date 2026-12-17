/**
 * #1947 — dining: plans and their member counter, subscriptions with diet,
 * meals served under a version, and the kitchen head count without students
 * away on leave.
 */
import 'reflect-metadata';
import { createMealPlanSchema, listMealSubscriptionsQuerySchema, saveMealServiceSchema, updateMealPlanSchema } from '@aibrains/shared-types';
import { PERMISSION_KEY } from '@app/auth/decorators/require-permission.decorator';
import { localIsoDate } from '@app/common-utils';
import { ResidentialDiningController } from './residential-dining.controller';
import { DiningKeys, ResidentialDiningService, subscriptionCovers } from './residential-dining.service';
import { ResidentialRollCallService } from './residential-roll-call.service';
import { ROOM_A, S1, S2, S3, SCHOOL, build, code, ctx, flags, setUp } from './residential.test-kit';

const TZ = 'Asia/Kathmandu';

afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

function kitchen() {
  flags({ acadResidential: 'on', acadDining: 'on' });
  const t = build();
  const identity = { getTenantTimezone: jest.fn().mockResolvedValue(TZ) };
  const rc = new ResidentialRollCallService(t.ddb, identity as any, t.audit, t.svc);
  const dining = new ResidentialDiningService(t.ddb, t.audit, t.svc, rc);
  return { ...t, dining, today: localIsoDate(TZ) };
}

const tomorrow = (d: string) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };
const serve = (dto: Record<string, unknown>) => saveMealServiceSchema.parse(dto);

describe('dining rules', () => {
  it('schemas: meals listed once, a change needed, served and unserved apart', () => {
    expect(createMealPlanSchema.safeParse({ name: 'Full board', meals: ['lunch', 'lunch'] }).success).toBe(false);
    expect(updateMealPlanSchema.safeParse({}).success).toBe(false);
    expect(saveMealServiceSchema.safeParse({ version: 0, served: [S1], unserved: [S1] }).success).toBe(false);
    expect(listMealSubscriptionsQuerySchema.parse({ all: 'true' }).all).toBe(true);
  });

  it('a subscription covers its from day through its to day', () => {
    expect(subscriptionCovers({ from: '2026-04-01' }, '2026-04-01')).toBe(true);
    expect(subscriptionCovers({ from: '2026-04-01', to: '2026-04-30' }, '2026-04-30')).toBe(true);
    expect(subscriptionCovers({ from: '2026-04-01', to: '2026-04-30' }, '2026-05-01')).toBe(false);
  });

  it('reads ask students:view and writes students:edit', () => {
    const perm = (h: keyof ResidentialDiningController) => Reflect.getMetadata(PERMISSION_KEY, ResidentialDiningController.prototype[h]);
    for (const h of ['listPlans', 'listSubscriptions', 'sheet', 'headcount'] as const) expect(perm(h)).toEqual({ resource: 'students', action: 'view' });
    for (const h of ['createPlan', 'updatePlan', 'setSubscription', 'endSubscription', 'serve'] as const) expect(perm(h)).toEqual({ resource: 'students', action: 'edit' });
  });
});

describe('ResidentialDiningService', () => {
  it('needs acadDining', async () => {
    const t = kitchen();
    flags({ acadResidential: 'on' });
    expect(await code(t.dining.listPlans(SCHOOL, ctx))).toBe('DINING_DISABLED');
  });

  it('plans count their open subscriptions; a plan in use cannot close and a closed plan takes no one', async () => {
    const t = kitchen();
    const full = await t.dining.createPlan(SCHOOL, { name: 'Full board', meals: ['breakfast', 'lunch', 'dinner'] }, ctx);
    const day = await t.dining.createPlan(SCHOOL, { name: 'Lunch only', meals: ['lunch'] }, ctx);
    await t.dining.setSubscription(SCHOOL, S1, { mealPlanId: full.mealPlanId, from: '2026-04-01', diet: 'vegetarian' }, ctx);
    await t.dining.setSubscription(SCHOOL, S2, { mealPlanId: full.mealPlanId, from: '2026-04-01' }, ctx);
    expect(await code(t.dining.setSubscription(SCHOOL, S3, { mealPlanId: full.mealPlanId, from: '2026-04-01' }, ctx))).toBe('STUDENT_NOT_FOUND');
    // A diet change on the same plan moves no counter; a plan switch moves both.
    await t.dining.setSubscription(SCHOOL, S1, { mealPlanId: full.mealPlanId, from: '2026-04-01', diet: 'jain' }, ctx);
    await t.dining.setSubscription(SCHOOL, S2, { mealPlanId: day.mealPlanId, from: '2026-05-01' }, ctx);
    const plans = Object.fromEntries((await t.dining.listPlans(SCHOOL, ctx)).map((p) => [p.name, p.members]));
    expect(plans).toEqual({ 'Full board': 1, 'Lunch only': 1 });

    expect(await code(t.dining.updatePlan(SCHOOL, full.mealPlanId, updateMealPlanSchema.parse({ isActive: false }), ctx))).toBe('MEAL_PLAN_IN_USE');
    await t.dining.endSubscription(SCHOOL, S1, { to: '2026-06-30' }, ctx);
    expect(await code(t.dining.endSubscription(SCHOOL, S1, { to: '2026-06-30' }, ctx))).toBe('SUBSCRIPTION_NOT_FOUND');
    expect((await t.dining.updatePlan(SCHOOL, full.mealPlanId, updateMealPlanSchema.parse({ isActive: false }), ctx)).isActive).toBe(false);
    expect(await code(t.dining.setSubscription(SCHOOL, S1, { mealPlanId: full.mealPlanId, from: '2026-07-01' }, ctx))).toBe('MEAL_PLAN_NOT_FOUND');

    expect((await t.dining.listSubscriptions(SCHOOL, listMealSubscriptionsQuerySchema.parse({}), ctx)).map((s) => s.studentId)).toEqual([S2]);
    expect((await t.dining.listSubscriptions(SCHOOL, listMealSubscriptionsQuerySchema.parse({ all: 'true' }), ctx))).toHaveLength(2);
  });

  it('a closure that raced a new subscription is refused rather than leaving a member on a closed plan', async () => {
    const t = kitchen();
    const plan = await t.dining.createPlan(SCHOOL, { name: 'Full board', meals: ['lunch'] }, ctx);
    // The subscription lands after the plan and its subscriptions were read: only the member counter can catch it.
    const svc = t.dining as any;
    const eating = svc.eatingFromToday.bind(svc);
    jest.spyOn(svc, 'eatingFromToday').mockImplementationOnce(async (...args: any[]) => {
      const n = await eating(...args);
      await t.dining.setSubscription(SCHOOL, S1, { mealPlanId: plan.mealPlanId, from: '2026-04-01' }, ctx);
      return n;
    });
    expect(await code(t.dining.updatePlan(SCHOOL, plan.mealPlanId, updateMealPlanSchema.parse({ isActive: false }), ctx))).toBe('DINING_CHANGED');
    expect(t.ddb.rows.get(DiningKeys.plan(SCHOOL, plan.mealPlanId))).toMatchObject({ isActive: true, members: 1 });
  });

  it('a sitting records who was served, versioned and limited to diners of that meal', async () => {
    const t = kitchen();
    const full = await t.dining.createPlan(SCHOOL, { name: 'Full board', meals: ['breakfast', 'dinner'] }, ctx);
    const day = await t.dining.createPlan(SCHOOL, { name: 'Lunch only', meals: ['lunch'] }, ctx);
    await t.dining.setSubscription(SCHOOL, S1, { mealPlanId: full.mealPlanId, from: '2026-04-01', diet: 'vegetarian', allergies: 'peanuts' }, ctx);
    await t.dining.setSubscription(SCHOOL, S2, { mealPlanId: day.mealPlanId, from: '2026-04-01' }, ctx);

    expect(await code(t.dining.sheet(SCHOOL, t.today, 'supper', ctx))).toBe('MEAL_KEY_INVALID');
    const blank = await t.dining.sheet(SCHOOL, t.today, 'dinner', ctx);
    expect(blank.diners.map((d) => d.studentId)).toEqual([S1]);
    expect(blank.counts).toMatchObject({ expected: 1, served: 0 });
    expect(blank.counts.byDiet.vegetarian).toBe(1);

    expect(await code(t.dining.serve(SCHOOL, t.today, 'dinner', serve({ version: 0, served: [S2] }), ctx))).toBe('NOT_SUBSCRIBED');
    expect(await code(t.dining.serve(SCHOOL, tomorrow(t.today), 'dinner', serve({ version: 0, served: [S1] }), ctx))).toBe('MEAL_FUTURE');
    const saved = await t.dining.serve(SCHOOL, t.today, 'dinner', serve({ version: 0, served: [S1], guests: 2 }), ctx);
    expect(saved).toMatchObject({ version: 1, guests: 2, counts: { served: 1 } });
    expect(await code(t.dining.serve(SCHOOL, t.today, 'dinner', serve({ version: 0, served: [S1] }), ctx))).toBe('MEAL_SHEET_CHANGED');
    const undone = await t.dining.serve(SCHOOL, t.today, 'dinner', serve({ version: 1, unserved: [S1] }), ctx);
    expect(undone).toMatchObject({ version: 2, guests: 2, counts: { served: 0 } });
  });

  it('the head count leaves out boarders away on leave and splits by diet', async () => {
    const t = kitchen();
    const residenceId = await setUp(t.svc);
    await t.svc.start(SCHOOL, { studentId: S1, residenceId, roomId: ROOM_A, bed: 'A', startDate: '2026-04-01' }, ctx);
    const plan = await t.dining.createPlan(SCHOOL, { name: 'Full board', meals: ['breakfast', 'lunch', 'dinner'] }, ctx);
    await t.dining.setSubscription(SCHOOL, S1, { mealPlanId: plan.mealPlanId, from: '2026-04-01', diet: 'vegetarian' }, ctx);
    await t.dining.setSubscription(SCHOOL, S2, { mealPlanId: plan.mealPlanId, from: '2026-04-01', diet: 'non_vegetarian', allergies: 'gluten' }, ctx);

    const now = Date.now();
    const leave = await t.leaves.create(SCHOOL, { studentId: S1, expectedOut: new Date(now - 3_600_000).toISOString(), expectedReturn: new Date(now + 3 * 86_400_000).toISOString(), reason: 'home' }, ctx);
    await t.leaves.decide(SCHOOL, leave.leaveId, { decision: 'approve' }, ctx);
    await t.leaves.markOut(SCHOOL, leave.leaveId, {}, ctx);
    await t.dining.serve(SCHOOL, t.today, 'lunch', serve({ version: 0, served: [S2], guests: 1 }), ctx);

    const count = await t.dining.headcount(SCHOOL, { date: t.today }, ctx);
    expect(count.meals.map((m) => m.meal)).toEqual(['breakfast', 'lunch', 'dinner']);
    const lunch = count.meals.find((m) => m.meal === 'lunch')!;
    expect(lunch).toMatchObject({ expected: 1, onLeave: 1, allergies: 1, served: 1, guests: 1 });
    expect(lunch.byDiet).toMatchObject({ non_vegetarian: 1, vegetarian: 0 });
  });

  it('#2180: a replaced subscription is kept, so earlier sittings keep their diners, once each', async () => {
    const t = kitchen();
    const full = await t.dining.createPlan(SCHOOL, { name: 'Full board', meals: ['breakfast', 'dinner'] }, ctx);
    const day = await t.dining.createPlan(SCHOOL, { name: 'Lunch only', meals: ['lunch'] }, ctx);
    await t.dining.setSubscription(SCHOOL, S1, { mealPlanId: full.mealPlanId, from: '2026-04-01' }, ctx);
    await t.dining.setSubscription(SCHOOL, S1, { mealPlanId: day.mealPlanId, from: '2026-09-01' }, ctx);
    expect(t.ddb.rows.get(DiningKeys.earlierSubscription(SCHOOL, S1, '2026-04-01'))).toMatchObject({ mealPlanId: full.mealPlanId, to: '2026-08-31', entityType: 'MEAL_SUBSCRIPTION_PERIOD' });
    expect((await t.dining.sheet(SCHOOL, '2026-08-31', 'dinner', ctx)).diners.map((d) => d.studentId)).toEqual([S1]);
    expect((await t.dining.sheet(SCHOOL, '2026-08-31', 'lunch', ctx)).diners).toHaveLength(0);
    expect((await t.dining.sheet(SCHOOL, '2026-09-01', 'dinner', ctx)).diners).toHaveLength(0);
    expect((await t.dining.sheet(SCHOOL, '2026-09-01', 'lunch', ctx)).diners.map((d) => d.studentId)).toEqual([S1]);
    // A correction that starts inside the kept one: the student is still listed once a day.
    await t.dining.setSubscription(SCHOOL, S1, { mealPlanId: full.mealPlanId, from: '2026-06-01' }, ctx);
    expect((await t.dining.sheet(SCHOOL, '2026-07-01', 'dinner', ctx)).diners).toHaveLength(1);
    const listed = await t.dining.listSubscriptions(SCHOOL, listMealSubscriptionsQuerySchema.parse({ all: 'true' }), ctx);
    expect(listed).toHaveLength(1);
  });

  it('#2180: a plan cannot close while a subscription ended with a later date still eats on it', async () => {
    const t = kitchen();
    const plan = await t.dining.createPlan(SCHOOL, { name: 'Full board', meals: ['lunch'] }, ctx);
    const other = await t.dining.createPlan(SCHOOL, { name: 'Lunch only', meals: ['lunch'] }, ctx);
    await t.dining.setSubscription(SCHOOL, S1, { mealPlanId: plan.mealPlanId, from: '2026-04-01' }, ctx);
    await t.dining.endSubscription(SCHOOL, S1, { to: tomorrow(t.today) }, ctx);
    const close = updateMealPlanSchema.parse({ isActive: false });
    expect(await code(t.dining.updatePlan(SCHOOL, plan.mealPlanId, close, ctx))).toBe('MEAL_PLAN_IN_USE');
    // Moving to another plan from tomorrow keeps today on the old one: still in use.
    await t.dining.setSubscription(SCHOOL, S2, { mealPlanId: plan.mealPlanId, from: '2026-04-01' }, ctx);
    await t.dining.setSubscription(SCHOOL, S2, { mealPlanId: other.mealPlanId, from: tomorrow(t.today) }, ctx);
    await t.dining.setSubscription(SCHOOL, S1, { mealPlanId: other.mealPlanId, from: '2026-04-01' }, ctx);
    expect(await code(t.dining.updatePlan(SCHOOL, plan.mealPlanId, close, ctx))).toBe('MEAL_PLAN_IN_USE');
    // Once every subscription on it has run out, it closes.
    await t.dining.setSubscription(SCHOOL, S2, { mealPlanId: other.mealPlanId, from: '2026-04-01' }, ctx);
    expect((await t.dining.updatePlan(SCHOOL, plan.mealPlanId, close, ctx)).isActive).toBe(false);
  });
});
