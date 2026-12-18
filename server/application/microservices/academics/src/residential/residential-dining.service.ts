/**
 * #1947 — dining: the school's meal plans (which meals they include), each
 * student's current plan with their diet and allergies, the meals served at
 * each sitting, and the kitchen's head count for a day. Any student of the
 * school may be on a plan; a boarder away on a leave covering the day is not
 * expected. Billing for meals is not here: a hostel fee that includes meals
 * needs nothing more.
 *
 * Rows (academics table, tenant partition):
 *   RES_MEAL_PLAN#{school}#{plan}    the plan; `members` counts open subscriptions
 *   RES_MEAL_SUB#{school}#{student}  the student's current (or last) subscription
 *   RES_MEAL_SUB#{school}#{student}#{from}  an earlier subscription, kept when a
 *                                    later one replaced it so past sittings keep their diners
 *   RES_MEAL#{school}#{date}#{meal}  who was served at a sitting
 */
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type {
  CreateMealPlanDto,
  EndMealSubscriptionDto,
  ListMealSubscriptionsQueryDto,
  MealHeadcountQueryDto,
  MealHeadcountResponseDto,
  MealPlanResponseDto,
  MealSheetResponseDto,
  MealSubscriptionResponseDto,
  SaveMealServiceDto,
  SetMealSubscriptionDto,
  UpdateMealPlanDto,
} from '@aibrains/shared-types';
import { DIETS, MEALS, mealKeySchema } from '@aibrains/shared-types';
import { academicFlagOn, localIsoDate } from '@app/common-utils';
import { DynamoDBClientService } from '../common/services/dynamodb-client.service';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import { EntityKeyBuilder, GSIKeyBuilder, type RequestContext } from '../common/entities/base.entity';
import type { Student } from '../common/entities/student.entity';
import { ResidentialService, failedAt, type Client } from './residential.service';
import { ResidentialRollCallService } from './residential-roll-call.service';
import { dayBefore } from './residential-fees.service';

type Meal = (typeof MEALS)[number];
type Diet = (typeof DIETS)[number];

export const DiningKeys = {
  plan: (schoolId: string, planId: string) => `RES_MEAL_PLAN#${schoolId}#${planId}`,
  planPrefix: (schoolId: string) => `RES_MEAL_PLAN#${schoolId}#`,
  subscription: (schoolId: string, studentId: string) => `RES_MEAL_SUB#${schoolId}#${studentId}`,
  subscriptionPrefix: (schoolId: string) => `RES_MEAL_SUB#${schoolId}#`,
  earlierSubscription: (schoolId: string, studentId: string, from: string) => `RES_MEAL_SUB#${schoolId}#${studentId}#${from}`,
  sitting: (schoolId: string, date: string, meal: string) => `RES_MEAL#${schoolId}#${date}#${meal}`,
};

export interface MealPlanRow {
  tenantId: string;
  entityKey: string;
  entityType: 'MEAL_PLAN';
  mealPlanId: string;
  schoolId: string;
  name: string;
  meals: Meal[];
  notes?: string;
  isActive: boolean;
  members: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}

export interface MealSubscriptionRow {
  tenantId: string;
  entityKey: string;
  entityType: 'MEAL_SUBSCRIPTION' | 'MEAL_SUBSCRIPTION_PERIOD';
  schoolId: string;
  studentId: string;
  mealPlanId: string;
  from: string;
  to?: string;
  diet?: Diet;
  allergies?: string;
  updatedAt: string;
  updatedBy: string;
}

export interface MealSittingRow {
  tenantId: string;
  entityKey: string;
  entityType: 'MEAL_SITTING';
  schoolId: string;
  date: string;
  meal: Meal;
  version: number;
  served: Record<string, { at: string; by: string }>;
  guests: number;
  updatedAt: string;
  updatedBy: string;
}

/** The subscription has the student eating on `date`. */
export function subscriptionCovers(s: Pick<MealSubscriptionRow, 'from' | 'to'>, date: string): boolean {
  return s.from <= date && (!s.to || date <= s.to);
}

const byDiet = (diets: Array<Diet | undefined>): Record<Diet | 'unspecified', number> => {
  const counts = Object.fromEntries([...DIETS, 'unspecified'].map((d) => [d, 0])) as Record<Diet | 'unspecified', number>;
  for (const d of diets) counts[d ?? 'unspecified'] += 1;
  return counts;
};

@Injectable()
export class ResidentialDiningService {
  constructor(
    private readonly dynamoDb: DynamoDBClientService,
    private readonly audit: AcademicAuditService,
    private readonly residential: ResidentialService,
    private readonly rollCalls: ResidentialRollCallService,
  ) {}

  // ── plans ───────────────────────────────────────────────────────────

  async listPlans(schoolId: string, context: RequestContext): Promise<MealPlanResponseDto[]> {
    const client = await this.gate(schoolId, context);
    return (await this.residential.all<MealPlanRow>(client, DiningKeys.planPrefix(schoolId), context)).sort((a, b) => a.name.localeCompare(b.name)).map(toPlan);
  }

  async createPlan(schoolId: string, dto: CreateMealPlanDto, context: RequestContext): Promise<MealPlanResponseDto> {
    const client = await this.gate(schoolId, context);
    const now = new Date().toISOString();
    const mealPlanId = randomUUID();
    const row: MealPlanRow = {
      tenantId: context.tenantId, entityKey: DiningKeys.plan(schoolId, mealPlanId), entityType: 'MEAL_PLAN', mealPlanId, schoolId,
      name: dto.name, meals: dto.meals, isActive: true, members: 0, createdAt: now, updatedAt: now, createdBy: context.userId, updatedBy: context.userId,
      ...(dto.notes && { notes: dto.notes }),
    };
    await this.audit.commit(client, context, [
      { Put: { TableName: this.table, Item: row, ConditionExpression: 'attribute_not_exists(entityKey)' } },
    ], [{ schoolId, action: 'MEAL_PLAN_CREATED', target: { type: 'meal_plan', id: mealPlanId }, after: { name: row.name, meals: row.meals } }]);
    return toPlan(row);
  }

  /** A plan with open subscriptions cannot be closed; the member counter catches a subscription racing the closure. */
  async updatePlan(schoolId: string, mealPlanId: string, dto: UpdateMealPlanDto, context: RequestContext): Promise<MealPlanResponseDto> {
    const client = await this.gate(schoolId, context);
    const current = await this.plan(client, schoolId, mealPlanId, context, { includeClosed: true });
    if (dto.isActive === false && current.isActive) {
      const stillEating = current.members > 0 ? current.members : await this.eatingFromToday(client, schoolId, mealPlanId, context);
      if (stillEating > 0) {
        throw new ConflictException({ code: 'MEAL_PLAN_IN_USE', message: 'End or move every subscription before closing the plan, and wait until ended ones have run out', meta: { members: stillEating } });
      }
    }
    const next: MealPlanRow = {
      ...current,
      ...(dto.name !== undefined && { name: dto.name }),
      ...(dto.meals !== undefined && { meals: dto.meals }),
      ...(dto.notes !== undefined && { notes: dto.notes }),
      ...(dto.isActive !== undefined && { isActive: dto.isActive }),
      updatedAt: new Date().toISOString(),
      updatedBy: context.userId,
    };
    await this.audit.commit(client, context, [
      {
        Put: {
          TableName: this.table, Item: next, ConditionExpression: 'updatedAt = :was AND #m = :seen',
          ExpressionAttributeNames: { '#m': 'members' }, ExpressionAttributeValues: { ':was': current.updatedAt, ':seen': current.members },
        },
      },
    ], [{
      schoolId, action: 'MEAL_PLAN_UPDATED', target: { type: 'meal_plan', id: mealPlanId },
      before: { name: current.name, meals: current.meals, isActive: current.isActive },
      after: { name: next.name, meals: next.meals, isActive: next.isActive },
    }]).catch((e) => { throw failedAt(e).includes(0) ? this.changedMeanwhile() : e; });
    return toPlan(next);
  }

  // ── subscriptions ───────────────────────────────────────────────────

  async listSubscriptions(schoolId: string, query: ListMealSubscriptionsQueryDto, context: RequestContext): Promise<MealSubscriptionResponseDto[]> {
    const client = await this.gate(schoolId, context);
    const rows = (await this.residential.all<MealSubscriptionRow>(client, DiningKeys.subscriptionPrefix(schoolId), context))
      .filter((r) => r.entityType !== 'MEAL_SUBSCRIPTION_PERIOD')
      .filter((r) => (query.all || !r.to) && (!query.mealPlanId || r.mealPlanId === query.mealPlanId));
    const names = await this.residential.studentNames(client, rows.map((r) => r.studentId), context);
    return rows.map((r) => toSubscription(r, names.get(r.studentId))).sort((a, b) => (a.studentName ?? '').localeCompare(b.studentName ?? ''));
  }

  /** Puts the student on the plan, replacing their current one; member counters move in the same transaction. */
  async setSubscription(schoolId: string, studentId: string, dto: SetMealSubscriptionDto, context: RequestContext): Promise<MealSubscriptionResponseDto> {
    const client = await this.gate(schoolId, context);
    const student = await this.dynamoDb.getItem<Student>(client, context.tenantId, EntityKeyBuilder.student(studentId));
    if (!student || student.gsi1pk !== GSIKeyBuilder.schoolScope(context.tenantId, schoolId) || student.mergedIntoStudentId) {
      throw new NotFoundException({ code: 'STUDENT_NOT_FOUND', message: `Student ${studentId} not found at the school` });
    }
    const plan = await this.plan(client, schoolId, dto.mealPlanId, context);
    const key = DiningKeys.subscription(schoolId, studentId);
    const current = await this.dynamoDb.getItem<MealSubscriptionRow>(client, context.tenantId, key);
    const wasOpenOn = current && !current.to ? current.mealPlanId : undefined;
    const now = new Date().toISOString();
    const kept = current && current.from < dto.from ? keepEarlier(current, dto.from, schoolId) : undefined;
    // Kept subscriptions never overlap the new one: those starting on or after it go, one running into it ends the day before.
    const earlier = await this.residential.all<MealSubscriptionRow>(client, `${key}#`, context);
    const reshaped = earlier.flatMap((p): Array<Record<string, unknown>> => {
      if (p.from >= dto.from) return [{ Delete: { TableName: this.table, Key: { tenantId: context.tenantId, entityKey: p.entityKey } } }];
      if (!p.to || p.to >= dto.from) return [{ Put: { TableName: this.table, Item: { ...p, to: dayBefore(dto.from) } } }];
      return [];
    });
    const row: MealSubscriptionRow = {
      tenantId: context.tenantId, entityKey: key, entityType: 'MEAL_SUBSCRIPTION', schoolId, studentId, mealPlanId: plan.mealPlanId,
      from: dto.from, updatedAt: now, updatedBy: context.userId,
      ...(dto.diet && { diet: dto.diet }),
      ...(dto.allergies && { allergies: dto.allergies }),
    };
    await this.audit.commit(client, context, [
      {
        Put: {
          TableName: this.table, Item: row,
          ...(current ? { ConditionExpression: 'updatedAt = :was', ExpressionAttributeValues: { ':was': current.updatedAt } } : { ConditionExpression: 'attribute_not_exists(entityKey)' }),
        },
      },
      wasOpenOn === plan.mealPlanId
        ? { ConditionCheck: { TableName: this.table, Key: { tenantId: context.tenantId, entityKey: plan.entityKey }, ConditionExpression: 'isActive = :t', ExpressionAttributeValues: { ':t': true } } }
        : this.count(plan.entityKey, 1, context, true),
      ...(wasOpenOn && wasOpenOn !== plan.mealPlanId ? [this.count(DiningKeys.plan(schoolId, wasOpenOn), -1, context)] : []),
      ...(kept ? [{ Put: { TableName: this.table, Item: kept } }] : []),
      ...reshaped,
    ], [{
      schoolId, action: 'MEAL_SUBSCRIPTION_SET', target: { type: 'student', id: studentId },
      before: current ? { mealPlanId: current.mealPlanId, from: current.from, to: current.to, diet: current.diet } : undefined,
      after: {
        mealPlanId: row.mealPlanId, from: row.from, diet: row.diet,
        ...(kept && { keptEarlier: { mealPlanId: kept.mealPlanId, from: kept.from, to: kept.to } }),
        ...(reshaped.length && { earlierReshaped: reshaped.length }),
      },
    }]).catch((e) => {
      const at = failedAt(e);
      if (at.includes(1)) throw new ConflictException({ code: 'MEAL_PLAN_INACTIVE', message: 'The plan was closed meanwhile' });
      throw at.length ? this.changedMeanwhile() : e;
    });
    return toSubscription(row);
  }

  async endSubscription(schoolId: string, studentId: string, dto: EndMealSubscriptionDto, context: RequestContext): Promise<MealSubscriptionResponseDto> {
    const client = await this.gate(schoolId, context);
    const current = await this.dynamoDb.getItem<MealSubscriptionRow>(client, context.tenantId, DiningKeys.subscription(schoolId, studentId));
    if (!current || current.to) throw new NotFoundException({ code: 'SUBSCRIPTION_NOT_FOUND', message: 'The student has no open meal subscription' });
    if (dto.to < current.from) throw new BadRequestException({ code: 'END_BEFORE_START', message: 'A subscription cannot end before it began', meta: { from: current.from } });
    const now = new Date().toISOString();
    const row: MealSubscriptionRow = { ...current, to: dto.to, updatedAt: now, updatedBy: context.userId };
    await this.audit.commit(client, context, [
      { Put: { TableName: this.table, Item: row, ConditionExpression: 'updatedAt = :was', ExpressionAttributeValues: { ':was': current.updatedAt } } },
      this.count(DiningKeys.plan(schoolId, current.mealPlanId), -1, context),
    ], [{ schoolId, action: 'MEAL_SUBSCRIPTION_ENDED', target: { type: 'student', id: studentId }, after: { mealPlanId: current.mealPlanId, to: dto.to } }])
      .catch((e) => { throw failedAt(e).length ? this.changedMeanwhile() : e; });
    return toSubscription(row);
  }

  // ── sittings and head count ─────────────────────────────────────────

  async sheet(schoolId: string, rawDate: string, rawMeal: string, context: RequestContext): Promise<MealSheetResponseDto> {
    const { date, meal } = this.key(rawDate, rawMeal);
    const client = await this.gate(schoolId, context);
    const timeZone = await this.rollCalls.timeZone(context);
    const [diners, sitting] = await Promise.all([
      this.diners(client, schoolId, date, timeZone, context),
      this.dynamoDb.getItem<MealSittingRow>(client, context.tenantId, DiningKeys.sitting(schoolId, date, meal)),
    ]);
    return this.view(client, schoolId, date, meal, diners.get(meal) ?? [], sitting, context);
  }

  /** Marks students served (merged with earlier saves) under the sheet's version. Only students on a plan with this meal that day. */
  async serve(schoolId: string, rawDate: string, rawMeal: string, dto: SaveMealServiceDto, context: RequestContext): Promise<MealSheetResponseDto> {
    const { date, meal } = this.key(rawDate, rawMeal);
    const client = await this.gate(schoolId, context);
    const timeZone = await this.rollCalls.timeZone(context);
    if (date > localIsoDate(timeZone)) throw new BadRequestException({ code: 'MEAL_FUTURE', message: 'Meals cannot be recorded for a later date' });
    const key = DiningKeys.sitting(schoolId, date, meal);
    const [diners, current] = await Promise.all([
      this.diners(client, schoolId, date, timeZone, context),
      this.dynamoDb.getItem<MealSittingRow>(client, context.tenantId, key),
    ]);
    if ((current?.version ?? 0) !== dto.version) {
      throw new ConflictException({ code: 'MEAL_SHEET_CHANGED', message: 'Someone saved this sitting since it was opened; reload it', meta: { version: current?.version ?? 0 } });
    }
    const eligible = new Set((diners.get(meal) ?? []).map((d) => d.studentId));
    const strangers = dto.served.filter((id) => !eligible.has(id));
    if (strangers.length) {
      throw new BadRequestException({ code: 'NOT_SUBSCRIBED', message: `These students have no plan with ${meal} that day; count them as guests`, meta: { studentIds: strangers } });
    }
    const now = new Date().toISOString();
    const served = { ...(current?.served ?? {}) };
    for (const id of dto.served) served[id] ??= { at: now, by: context.userId };
    for (const id of dto.unserved) delete served[id];
    const row: MealSittingRow = {
      tenantId: context.tenantId, entityKey: key, entityType: 'MEAL_SITTING', schoolId, date, meal, version: dto.version + 1, served,
      guests: dto.guests ?? current?.guests ?? 0, updatedAt: now, updatedBy: context.userId,
    };
    await this.audit.commit(client, context, [
      {
        Put: {
          TableName: this.table, Item: row,
          ...(current ? { ConditionExpression: 'version = :v', ExpressionAttributeValues: { ':v': current.version } } : { ConditionExpression: 'attribute_not_exists(entityKey)' }),
        },
      },
    ], [{ schoolId, action: 'MEAL_SERVICE_SAVED', target: { type: 'meal_sitting', id: `${date}#${meal}` }, after: { served: Object.keys(served).length, guests: row.guests, version: row.version } }])
      .catch((e) => {
        throw failedAt(e).includes(0) ? new ConflictException({ code: 'MEAL_SHEET_CHANGED', message: 'Someone saved this sitting at the same time; reload it' }) : e;
      });
    return this.view(client, schoolId, date, meal, diners.get(meal) ?? [], row, context);
  }

  async headcount(schoolId: string, query: MealHeadcountQueryDto, context: RequestContext): Promise<MealHeadcountResponseDto> {
    const client = await this.gate(schoolId, context);
    const timeZone = await this.rollCalls.timeZone(context);
    const [diners, sittings] = await Promise.all([
      this.diners(client, schoolId, query.date, timeZone, context),
      this.dynamoDb.batchGetItems<MealSittingRow>(client, MEALS.map((m) => ({ tenantId: context.tenantId, entityKey: DiningKeys.sitting(schoolId, query.date, m) }))),
    ]);
    const byMeal = new Map(sittings.map((s) => [s.meal, s]));
    return {
      date: query.date,
      meals: MEALS.filter((m) => diners.has(m) || byMeal.has(m)).map((meal) => {
        const all = diners.get(meal) ?? [];
        const expected = all.filter((d) => !d.onLeave);
        return {
          meal, expected: expected.length, onLeave: all.length - expected.length,
          byDiet: byDiet(expected.map((d) => d.diet)), allergies: expected.filter((d) => d.allergies).length,
          served: Object.keys(byMeal.get(meal)?.served ?? {}).length, guests: byMeal.get(meal)?.guests ?? 0,
        };
      }),
    };
  }

  // ── helpers ─────────────────────────────────────────────────────────

  private get table(): string {
    return this.dynamoDb.getTableName();
  }

  private async gate(schoolId: string, context: RequestContext): Promise<Client> {
    if (!(await academicFlagOn('acadDining', context.tenantId))) {
      throw new ConflictException({ code: 'DINING_DISABLED', message: 'Dining is not turned on for this tenant', meta: { flag: 'acadDining' } });
    }
    return this.residential.gate(schoolId, context);
  }

  private key(date: string, meal: string): { date: string; meal: Meal } {
    const parsed = mealKeySchema.safeParse({ date, meal });
    if (!parsed.success) {
      throw new BadRequestException({ code: 'MEAL_KEY_INVALID', message: `A sitting is named by a date (YYYY-MM-DD) and a meal (${MEALS.join(', ')})` });
    }
    return parsed.data as { date: string; meal: Meal };
  }

  private async plan(client: Client, schoolId: string, mealPlanId: string, context: RequestContext, opts: { includeClosed?: boolean } = {}): Promise<MealPlanRow> {
    const row = await this.dynamoDb.getItem<MealPlanRow>(client, context.tenantId, DiningKeys.plan(schoolId, mealPlanId));
    if (!row || (!opts.includeClosed && !row.isActive)) throw new NotFoundException({ code: 'MEAL_PLAN_NOT_FOUND', message: `Meal plan ${mealPlanId} not found at the school` });
    return row;
  }

  /** Moves a plan's member counter; a join also requires the plan to be open. */
  private count(planKey: string, by: 1 | -1, context: RequestContext, mustBeOpen = false) {
    return {
      Update: {
        TableName: this.table, Key: { tenantId: context.tenantId, entityKey: planKey },
        UpdateExpression: 'ADD #m :by', ExpressionAttributeNames: { '#m': 'members' },
        ...(mustBeOpen
          ? { ConditionExpression: 'isActive = :t', ExpressionAttributeValues: { ':by': by, ':t': true } }
          : { ConditionExpression: 'attribute_exists(entityKey)', ExpressionAttributeValues: { ':by': by } }),
      },
    };
  }

  /** Who eats each meal on `date`: subscriptions covering the day on a plan with that meal, flagged when a leave has them away. */
  private async diners(client: Client, schoolId: string, date: string, timeZone: string, context: RequestContext) {
    const [subs, plans] = await Promise.all([
      this.residential.all<MealSubscriptionRow>(client, DiningKeys.subscriptionPrefix(schoolId), context),
      this.residential.all<MealPlanRow>(client, DiningKeys.planPrefix(schoolId), context),
    ]);
    const meals = new Map(plans.map((p) => [p.mealPlanId, p.meals]));
    // A correction can start a newer subscription inside a kept one: the latest start wins the day.
    const latest = new Map<string, MealSubscriptionRow>();
    for (const s of subs) {
      if (!subscriptionCovers(s, date) || !meals.has(s.mealPlanId)) continue;
      const seen = latest.get(s.studentId);
      if (!seen || s.from > seen.from) latest.set(s.studentId, s);
    }
    const eating = [...latest.values()];
    const away = await this.rollCalls.leavesOn(client, schoolId, date, timeZone, eating.map((s) => s.studentId), context);
    const byMeal = new Map<Meal, Array<MealSubscriptionRow & { onLeave: boolean }>>();
    for (const s of eating) {
      for (const m of meals.get(s.mealPlanId)!) byMeal.set(m, [...(byMeal.get(m) ?? []), { ...s, onLeave: away.has(s.studentId) }]);
    }
    return byMeal;
  }

  private async view(
    client: Client, schoolId: string, date: string, meal: Meal, diners: Array<MealSubscriptionRow & { onLeave: boolean }>, sitting: MealSittingRow | null, context: RequestContext,
  ): Promise<MealSheetResponseDto> {
    const names = await this.residential.studentNames(client, diners.map((d) => d.studentId), context);
    const served = sitting?.served ?? {};
    const rows = diners
      .map((d) => ({
        studentId: d.studentId, mealPlanId: d.mealPlanId, onLeave: d.onLeave, served: !!served[d.studentId],
        ...(names.get(d.studentId) && { studentName: names.get(d.studentId) }),
        ...(d.diet && { diet: d.diet }),
        ...(d.allergies && { allergies: d.allergies }),
      }))
      .sort((a, b) => (a.studentName ?? '').localeCompare(b.studentName ?? ''));
    const expected = rows.filter((r) => !r.onLeave);
    return {
      schoolId, date, meal, version: sitting?.version ?? 0, guests: sitting?.guests ?? 0, diners: rows,
      counts: { expected: expected.length, onLeave: rows.length - expected.length, served: rows.filter((r) => r.served).length, byDiet: byDiet(expected.map((r) => r.diet)) },
    };
  }

  /** Subscriptions on the plan (current or kept) still covering today or a later day, in the school's time zone. */
  private async eatingFromToday(client: Client, schoolId: string, mealPlanId: string, context: RequestContext): Promise<number> {
    const today = localIsoDate(await this.rollCalls.timeZone(context));
    const subs = await this.residential.all<MealSubscriptionRow>(client, DiningKeys.subscriptionPrefix(schoolId), context);
    return subs.filter((s) => s.mealPlanId === mealPlanId && (!s.to || s.to >= today)).length;
  }

  private changedMeanwhile() {
    return new ConflictException({ code: 'DINING_CHANGED', message: 'Someone changed this at the same time; reload and try again' });
  }
}

/** The replaced subscription as a kept row, ending the day before the new one starts (or earlier, if it had already ended). */
function keepEarlier(current: MealSubscriptionRow, nextFrom: string, schoolId: string): MealSubscriptionRow {
  const end = dayBefore(nextFrom);
  return {
    ...current, entityKey: DiningKeys.earlierSubscription(schoolId, current.studentId, current.from), entityType: 'MEAL_SUBSCRIPTION_PERIOD',
    to: current.to && current.to < end ? current.to : end,
  };
}

function toPlan(r: MealPlanRow): MealPlanResponseDto {
  return {
    mealPlanId: r.mealPlanId, schoolId: r.schoolId, name: r.name, meals: r.meals, isActive: r.isActive, members: Math.max(0, r.members ?? 0),
    createdAt: r.createdAt, updatedAt: r.updatedAt, ...(r.notes && { notes: r.notes }),
  };
}

function toSubscription(r: MealSubscriptionRow, studentName?: string): MealSubscriptionResponseDto {
  return {
    studentId: r.studentId, mealPlanId: r.mealPlanId, from: r.from, updatedAt: r.updatedAt,
    ...(studentName && { studentName }),
    ...(r.to && { to: r.to }),
    ...(r.diet && { diet: r.diet }),
    ...(r.allergies && { allergies: r.allergies }),
  };
}
