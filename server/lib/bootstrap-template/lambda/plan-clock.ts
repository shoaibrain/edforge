/**
 * #1958 slice 3c — the plan clock. Runs once a day just after midnight in
 * Nepal and moves tenant plan rows on by their dates:
 *
 * - a trial whose `trialEndsOn` has come becomes the free plan (`FREE`,
 *   `active`) with the free-tier active-student cap. Every module stays open
 *   (quota-based freemium, no locked modules); only new students above the cap
 *   are refused, by the academics quota check;
 * - a trial ending within the warning window gets one `TrialEndingSoon` event;
 * - an `overdue` plan whose `readonlyFrom` has come becomes `readonly`. Nothing
 *   writes `overdue` until plan invoices exist (#1860), so this branch is idle
 *   until then.
 *
 * Rows are found through the platform table's GSI1 sweep keys
 * (`LIFECYCLE#{state}` / `{dueDay}#{tenantId}`), never by a scan. Every
 * transition is a conditional update on `version` with an audit row in the
 * same transaction, then a `PlanLifecycleChanged` event once it commits.
 *
 * The free-tier cap is configuration (`FREE_TIER_ACTIVE_STUDENT_CAP`, price
 * and size are owner decision #1952). Without it, expired trials are left in
 * trial (the school keeps full access) with one info log line; that is not a
 * failure, so the control-plane errors alarm stays quiet.
 */
import { randomUUID } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { addDays, nepalDay, type PlanLifecycleState } from './plan-rows';

export const PLAN_CLOCK_EVENT_SOURCE = 'edforge.plan-clock';
export const PLAN_LIFECYCLE_CHANGED = 'PlanLifecycleChanged';
export const TRIAL_ENDING_SOON = 'TrialEndingSoon';
export const DEFAULT_TRIAL_WARNING_DAYS = 7;

export interface PlanClockConfig {
  /** Active-student cap of the free plan; undefined when not configured. */
  freeTierCap?: number;
  /** How many days before `trialEndsOn` the one warning event goes out. */
  trialWarningDays: number;
}

export interface PlanEvent {
  detailType: typeof PLAN_LIFECYCLE_CHANGED | typeof TRIAL_ENDING_SOON;
  detail: Record<string, unknown>;
}

export interface PlanClockDeps {
  ddb: { send(command: unknown): Promise<any> };
  table: string;
  now(): Date;
  newId(): string;
  emit(events: PlanEvent[]): Promise<void>;
  log(message: string): void;
}

export interface PlanClockSummary {
  day: string;
  trialsEnded: number;
  trialsWarned: number;
  madeReadonly: number;
  skipped: number;
  /** Ended trials left running because the free-tier cap is not configured. */
  trialsPendingCap: number;
  failures: string[];
}

/** Reads the cap and warning window from the environment. A cap that is missing or not a whole number is unset. */
export function configFromEnv(env: NodeJS.ProcessEnv): PlanClockConfig {
  const capText = (env.FREE_TIER_ACTIVE_STUDENT_CAP ?? '').trim();
  const cap = /^\d+$/.test(capText) ? Number(capText) : undefined;
  const warnText = (env.TRIAL_WARNING_DAYS ?? '').trim();
  const warn = /^\d+$/.test(warnText) ? Number(warnText) : DEFAULT_TRIAL_WARNING_DAYS;
  return { freeTierCap: cap, trialWarningDays: warn };
}

async function queryAll(deps: PlanClockDeps, gsi1pk: string, range: { from?: string; before: string }): Promise<Record<string, any>[]> {
  const items: Record<string, any>[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const out = await deps.ddb.send(new QueryCommand({
      TableName: deps.table,
      IndexName: 'GSI1',
      KeyConditionExpression: range.from
        ? 'gsi1pk = :pk AND gsi1sk BETWEEN :from AND :before'
        : 'gsi1pk = :pk AND gsi1sk < :before',
      ExpressionAttributeValues: { ':pk': gsi1pk, ':before': range.before, ...(range.from ? { ':from': range.from } : {}) },
      ExclusiveStartKey: startKey,
    }));
    items.push(...((out.Items ?? []) as Record<string, any>[]));
    startKey = out.LastEvaluatedKey;
  } while (startKey);
  return items.filter((i) => i.sk === 'PLAN');
}

function isConflict(e: unknown): boolean {
  const name = (e as { name?: string })?.name;
  return name === 'ConditionalCheckFailedException' || name === 'TransactionCanceledException';
}

/**
 * One state transition: the conditional update on the expected state and
 * version, the audit row, both or neither. False when the row moved since it
 * was read (someone else changed it; leave it to them).
 */
async function transition(
  deps: PlanClockDeps,
  row: Record<string, any>,
  to: { state: PlanLifecycleState; set: Record<string, unknown>; remove: string[] },
): Promise<boolean> {
  const now = deps.now();
  const from = row.lifecycleState as PlanLifecycleState;
  const version = typeof row.version === 'number' ? row.version : undefined;
  const names: Record<string, string> = { '#state': 'lifecycleState', '#version': 'version' };
  const values: Record<string, unknown> = {
    ':from': from, ':to': to.state, ':next': (version ?? 0) + 1, ':at': now.toISOString(), ':by': 'system', ':src': 'plan-clock',
  };
  const sets = ['#state = :to', '#version = :next', 'updatedAt = :at', 'updatedBy = :by', '#source = :src'];
  names['#source'] = 'source';
  Object.entries(to.set).forEach(([field, value], i) => {
    names[`#f${i}`] = field;
    values[`:v${i}`] = value;
    sets.push(`#f${i} = :v${i}`);
  });
  if (version !== undefined) values[':v'] = version;
  const versionCheck = version !== undefined ? '#version = :v' : 'attribute_not_exists(#version)';
  const remove = to.remove.length ? ` REMOVE ${to.remove.join(', ')}` : '';

  try {
    await deps.ddb.send(new TransactWriteCommand({
      TransactItems: [
        { Update: {
          TableName: deps.table,
          Key: { pk: row.pk, sk: 'PLAN' },
          ConditionExpression: `#state = :from AND ${versionCheck}`,
          UpdateExpression: `SET ${sets.join(', ')}${remove}`,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        } },
        { Put: {
          TableName: deps.table,
          ConditionExpression: 'attribute_not_exists(pk)',
          Item: {
            pk: row.pk, sk: `AUDIT#${now.toISOString()}#${deps.newId()}`,
            kind: 'PLAN_TRANSITION', from, to: to.state, changes: to.set, by: 'system', source: 'plan-clock', at: now.toISOString(),
          },
        } },
      ],
    }));
    return true;
  } catch (e) {
    if (isConflict(e)) return false;
    throw e;
  }
}

export async function runPlanClock(deps: PlanClockDeps, config: PlanClockConfig): Promise<PlanClockSummary> {
  const day = nepalDay(deps.now());
  const tomorrow = addDays(day, 1);
  const summary: PlanClockSummary = { day, trialsEnded: 0, trialsWarned: 0, madeReadonly: 0, skipped: 0, trialsPendingCap: 0, failures: [] };
  const events: PlanEvent[] = [];
  const attempt = async (tenantId: string, what: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      summary.failures.push(`${what} ${tenantId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // Trials whose end day has come (trialEndsOn <= today). The free-tier size is an open owner decision (#1952):
  // until it is configured, expiry is skipped with one info line and no failure, so the alarm stays quiet.
  const ended = await queryAll(deps, 'LIFECYCLE#trial', { before: tomorrow });
  if (ended.length && config.freeTierCap === undefined) {
    summary.trialsPendingCap = ended.length;
    deps.log(`plan_clock.info ${ended.length} trial(s) past their end day left running: FREE_TIER_ACTIVE_STUDENT_CAP is not set`);
  }
  for (const row of config.freeTierCap === undefined ? [] : ended) {
    const cap = config.freeTierCap as number;
    await attempt(row.pk, 'trial-end', async () => {
      const moved = await transition(deps, row, {
        state: 'active',
        set: { planCode: 'FREE', activeStudentCap: cap, trialEndedOn: day },
        remove: ['gsi1pk', 'gsi1sk', 'trialWarnedOn'],
      });
      if (!moved) { summary.skipped++; return; }
      summary.trialsEnded++;
      events.push({ detailType: PLAN_LIFECYCLE_CHANGED, detail: {
        tenantId: row.pk, from: 'trial', to: 'active', planCode: 'FREE', activeStudentCap: cap, trialEndsOn: row.trialEndsOn, day,
      } });
    });
  }

  // Trials ending in the warning window that have not been warned yet.
  if (config.trialWarningDays > 0) {
    const until = addDays(day, config.trialWarningDays + 1);
    for (const row of await queryAll(deps, 'LIFECYCLE#trial', { from: tomorrow, before: until })) {
      if (row.trialWarnedOn) continue;
      await attempt(row.pk, 'trial-warning', async () => {
        try {
          await deps.ddb.send(new UpdateCommand({
            TableName: deps.table,
            Key: { pk: row.pk, sk: 'PLAN' },
            ConditionExpression: 'lifecycleState = :trial AND attribute_not_exists(trialWarnedOn)',
            UpdateExpression: 'SET trialWarnedOn = :day',
            ExpressionAttributeValues: { ':trial': 'trial', ':day': day },
          }));
        } catch (e) {
          if (isConflict(e)) { summary.skipped++; return; }
          throw e;
        }
        summary.trialsWarned++;
        const daysLeft = Math.round((Date.parse(`${row.trialEndsOn}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86_400_000);
        events.push({ detailType: TRIAL_ENDING_SOON, detail: { tenantId: row.pk, trialEndsOn: row.trialEndsOn, daysLeft, day } });
      });
    }
  }

  // Overdue plans whose read-only day has come.
  for (const row of await queryAll(deps, 'LIFECYCLE#overdue', { before: tomorrow })) {
    await attempt(row.pk, 'readonly', async () => {
      const moved = await transition(deps, row, { state: 'readonly', set: { readonlySince: day }, remove: ['gsi1pk', 'gsi1sk'] });
      if (!moved) { summary.skipped++; return; }
      summary.madeReadonly++;
      events.push({ detailType: PLAN_LIFECYCLE_CHANGED, detail: {
        tenantId: row.pk, from: 'overdue', to: 'readonly', planCode: row.planCode, readonlyFrom: row.readonlyFrom, day,
      } });
    });
  }

  if (events.length) {
    try {
      await deps.emit(events);
    } catch (e) {
      summary.failures.push(`emit: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  deps.log(JSON.stringify({ action: 'plan_clock.run', ...summary, failures: summary.failures.length }));
  for (const f of summary.failures) deps.log(`plan_clock.failure ${f}`);
  return summary;
}

function realDeps(): PlanClockDeps {
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  const bus = new EventBridgeClient({});
  return {
    ddb,
    table: process.env.PLATFORM_TABLE_NAME as string,
    now: () => new Date(),
    newId: () => randomUUID(),
    log: (m) => console.log(m),
    emit: async (events) => {
      for (let i = 0; i < events.length; i += 10) {
        const res = await bus.send(new PutEventsCommand({
          Entries: events.slice(i, i + 10).map((e) => ({
            EventBusName: process.env.EVENT_BUS_NAME, Source: PLAN_CLOCK_EVENT_SOURCE, DetailType: e.detailType, Detail: JSON.stringify(e.detail),
          })),
        }));
        if (res.FailedEntryCount) throw new Error(`${res.FailedEntryCount} plan event(s) were not accepted by the bus`);
      }
    },
  };
}

/** Scheduler entry point. A run with any failure throws after finishing the others, so the errors alarm fires. */
export const handler = async (): Promise<PlanClockSummary> => {
  const summary = await runPlanClock(realDeps(), configFromEnv(process.env));
  if (summary.failures.length) {
    throw new Error(`plan clock: ${summary.failures.length} failure(s) on ${summary.day}; first: ${summary.failures[0]}`);
  }
  return summary;
};
