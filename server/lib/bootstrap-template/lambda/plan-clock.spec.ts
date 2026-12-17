import { configFromEnv, runPlanClock, PLAN_LIFECYCLE_CHANGED, TRIAL_ENDING_SOON, type PlanClockDeps, type PlanEvent } from './plan-clock';
import { addDays, nepalDay, trialPlanRow } from './plan-rows';

// 18:20 UTC on 16 Dec is 00:05 on 17 Dec in Nepal.
const NOW = new Date('2026-12-16T18:20:00.000Z');
const TODAY = '2026-12-17';

type Row = Record<string, any>;

/** A tiny in-memory platform table: GSI1 queries by key range and conditional writes that check state and version. */
function fakeTable(rows: Row[], opts: { failUpdateFor?: string; failDelete?: boolean } = {}) {
  const sent: any[] = [];
  const byKey = new Map(rows.map((r) => [`${r.pk}|${r.sk}`, { ...r }]));
  const conflict = () => Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' });
  const applyUpdate = (u: any) => {
    const row = byKey.get(`${u.Key.pk}|${u.Key.sk}`);
    if (opts.failUpdateFor === u.Key.pk) throw new Error('boom');
    const v = u.ExpressionAttributeValues;
    if (!row) throw conflict();
    if (u.ConditionExpression.includes('#state = :from') && row.lifecycleState !== v[':from']) throw conflict();
    if (u.ConditionExpression.includes('#version = :v') && row.version !== v[':v']) throw conflict();
    if (u.ConditionExpression.includes('attribute_not_exists(#version)') && row.version !== undefined) throw conflict();
    if (u.ConditionExpression.includes('attribute_not_exists(trialWarnedOn)') && row.trialWarnedOn) {
      throw Object.assign(new Error('cc'), { name: 'ConditionalCheckFailedException' });
    }
    const names = u.ExpressionAttributeNames ?? {};
    const [setPart, removePart] = u.UpdateExpression.replace(/^SET /, '').split(' REMOVE ');
    for (const assignment of setPart.split(', ')) {
      const [lhs, rhs] = assignment.split(' = ');
      row[names[lhs] ?? lhs] = v[rhs];
    }
    for (const field of (removePart ?? '').split(', ').filter(Boolean)) delete row[field];
  };
  const ddb = {
    send: async (cmd: any) => {
      const name = cmd.constructor.name;
      const input = cmd.input;
      sent.push({ name, input });
      if (name === 'QueryCommand') {
        const v = input.ExpressionAttributeValues;
        const items = [...byKey.values()]
          .filter((r) => r.gsi1pk === v[':pk'] && (v[':before'] === undefined || r.gsi1sk < v[':before']) && (v[':from'] === undefined || r.gsi1sk >= v[':from']))
          .sort((a, b) => a.gsi1sk.localeCompare(b.gsi1sk));
        return { Items: items.map((r) => ({ ...r })) };
      }
      if (name === 'UpdateCommand') { applyUpdate(input); return {}; }
      if (name === 'DeleteCommand') {
        if (opts.failDelete) throw new Error('delete down');
        if (input.ConditionExpression !== 'begins_with(sk, :o)' || !String(input.Key.sk).startsWith(input.ExpressionAttributeValues[':o'])) {
          throw Object.assign(new Error('cc'), { name: 'ConditionalCheckFailedException' });
        }
        byKey.delete(`${input.Key.pk}|${input.Key.sk}`); return {};
      }
      if (name === 'TransactWriteCommand') {
        const [update, ...puts] = input.TransactItems;
        try { applyUpdate(update.Update); } catch (e: any) {
          throw e.name === 'ConditionalCheckFailedException' ? Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' }) : e;
        }
        for (const put of puts) byKey.set(`${put.Put.Item.pk}|${put.Put.Item.sk}`, put.Put.Item);
        return {};
      }
      throw new Error(`unexpected ${name}`);
    },
  };
  return { ddb, sent, row: (pk: string, sk = 'PLAN') => byKey.get(`${pk}|${sk}`), all: () => [...byKey.values()] };
}

let idSeq = 0;
function deps(table: ReturnType<typeof fakeTable>, emitted: PlanEvent[], emitFails = false): PlanClockDeps {
  return {
    ddb: table.ddb,
    table: 'edforge-platform-basic',
    now: () => NOW,
    newId: () => `id-${++idSeq}`,
    emit: async (events) => { if (emitFails) throw new Error('bus down'); emitted.push(...events); },
    log: () => undefined,
  };
}

/** A trial row that started `startedDaysAgo` days before today, 60-day trial. */
function trialStartedDaysAgo(tenantId: string, startedDaysAgo: number): Row {
  const start = new Date(Date.parse(`${TODAY}T06:00:00Z`) - startedDaysAgo * 86_400_000);
  return trialPlanRow(tenantId, start, 60);
}

describe('plan-rows', () => {
  it('nepalDay rolls over at 18:15 UTC', () => {
    expect(nepalDay(new Date('2026-12-16T18:14:00Z'))).toBe('2026-12-16');
    expect(nepalDay(new Date('2026-12-16T18:15:00Z'))).toBe('2026-12-17');
  });

  it('a trial row starts today in Nepal, ends 60 days later, carries the sweep keys and no cap', () => {
    const row = trialPlanRow('tenant-a', NOW, 60);
    expect(row).toMatchObject({
      planCode: 'FREE_TRIAL', lifecycleState: 'trial', trialStartsOn: TODAY, trialEndsOn: addDays(TODAY, 60),
      gsi1pk: 'LIFECYCLE#trial', gsi1sk: `${addDays(TODAY, 60)}#tenant-a`, version: 1,
    });
    expect(row).not.toHaveProperty('activeStudentCap');
  });

  it('refuses a trial length that is not a positive whole number', () => {
    expect(() => trialPlanRow('t', NOW, 0)).toThrow();
    expect(() => trialPlanRow('t', NOW, 1.5)).toThrow();
  });
});

describe('configFromEnv', () => {
  it('reads a whole-number cap and warning window', () => {
    expect(configFromEnv({ FREE_TIER_ACTIVE_STUDENT_CAP: '50', TRIAL_WARNING_DAYS: '10' })).toEqual({ freeTierCap: 50, trialWarningDays: 10, billing: { pricePerStudentNpr: undefined, freeStudents: 0 } });
  });
  it('treats a missing or malformed cap as unset and defaults the window to 7', () => {
    expect(configFromEnv({})).toEqual({ freeTierCap: undefined, trialWarningDays: 7, billing: { pricePerStudentNpr: undefined, freeStudents: 0 } });
    expect(configFromEnv({ FREE_TIER_ACTIVE_STUDENT_CAP: '-3' }).freeTierCap).toBeUndefined();
    expect(configFromEnv({ FREE_TIER_ACTIVE_STUDENT_CAP: 'fifty' }).freeTierCap).toBeUndefined();
  });
});

describe('runPlanClock', () => {
  const config = { freeTierCap: 50, trialWarningDays: 7 };

  it('ends a trial on its end day: free plan, cap set, sweep keys removed, audit row, one event', async () => {
    const table = fakeTable([trialStartedDaysAgo('tenant-end', 60)]);
    const emitted: PlanEvent[] = [];
    const s = await runPlanClock(deps(table, emitted), config);

    expect(s).toMatchObject({ day: TODAY, trialsEnded: 1, failures: [] });
    const plan = table.row('tenant-end')!;
    expect(plan).toMatchObject({ planCode: 'FREE', lifecycleState: 'active', activeStudentCap: 50, trialEndedOn: TODAY, version: 2, updatedBy: 'system', source: 'plan-clock' });
    expect(plan.gsi1pk).toBeUndefined();
    expect(plan.gsi1sk).toBeUndefined();
    const audit = table.all().filter((r) => String(r.sk).startsWith('AUDIT#'));
    expect(audit).toEqual([expect.objectContaining({ pk: 'tenant-end', kind: 'PLAN_TRANSITION', from: 'trial', to: 'active' })]);
    expect(emitted).toEqual([{ detailType: PLAN_LIFECYCLE_CHANGED, detail: expect.objectContaining({ tenantId: 'tenant-end', from: 'trial', to: 'active', activeStudentCap: 50 }) }]);
  });

  it('leaves a trial alone the day before it ends, and warns it once', async () => {
    const table = fakeTable([trialStartedDaysAgo('tenant-soon', 59)]);
    const emitted: PlanEvent[] = [];
    const first = await runPlanClock(deps(table, emitted), config);
    expect(first).toMatchObject({ trialsEnded: 0, trialsWarned: 1 });
    expect(table.row('tenant-soon')).toMatchObject({ lifecycleState: 'trial', trialWarnedOn: TODAY });
    expect(emitted).toEqual([{ detailType: TRIAL_ENDING_SOON, detail: expect.objectContaining({ tenantId: 'tenant-soon', daysLeft: 1 }) }]);

    const second = await runPlanClock(deps(table, emitted), config);
    expect(second.trialsWarned).toBe(0);
    expect(emitted).toHaveLength(1);
  });

  it('does not warn a trial that ends after the window', async () => {
    const table = fakeTable([trialStartedDaysAgo('tenant-later', 40)]);
    const emitted: PlanEvent[] = [];
    const s = await runPlanClock(deps(table, emitted), config);
    expect(s).toMatchObject({ trialsEnded: 0, trialsWarned: 0 });
    expect(emitted).toEqual([]);
  });

  it('a trial the clock missed for days still ends', async () => {
    const table = fakeTable([trialStartedDaysAgo('tenant-late', 75)]);
    const s = await runPlanClock(deps(table, []), config);
    expect(s.trialsEnded).toBe(1);
  });

  it('without a configured cap no trial ends, one info line says why, and the run does not fail', async () => {
    const table = fakeTable([trialStartedDaysAgo('tenant-end', 61), trialStartedDaysAgo('tenant-end-2', 60)]);
    const emitted: PlanEvent[] = [];
    const logs: string[] = [];
    const s = await runPlanClock({ ...deps(table, emitted), log: (m) => logs.push(m) }, { freeTierCap: undefined, trialWarningDays: 7 });
    expect(s).toMatchObject({ trialsEnded: 0, trialsPendingCap: 2, failures: [] });
    expect(logs.filter((l) => l.includes('FREE_TIER_ACTIVE_STUDENT_CAP'))).toEqual([expect.stringContaining('plan_clock.info 2 trial(s)')]);
    expect(table.row('tenant-end')).toMatchObject({ lifecycleState: 'trial', gsi1pk: 'LIFECYCLE#trial' });
    expect(emitted).toEqual([]);
  });

  it('a row changed since it was read (version moved) is skipped, not overwritten', async () => {
    const row = trialStartedDaysAgo('tenant-raced', 60);
    const table = fakeTable([row]);
    const d = deps(table, []);
    const realSend = d.ddb.send;
    d.ddb = { send: async (cmd: any) => {
      if (cmd.constructor.name === 'TransactWriteCommand') table.row('tenant-raced')!.version = 7;
      return realSend(cmd);
    } };
    const s = await runPlanClock(d, config);
    expect(s).toMatchObject({ trialsEnded: 0, skipped: 1, failures: [] });
    expect(table.row('tenant-raced')!.lifecycleState).toBe('trial');
  });

  it('a row with no version (written before versions) still ends, guarded on the version being absent', async () => {
    const { version: _drop, ...row } = trialStartedDaysAgo('tenant-old', 60);
    const table = fakeTable([row]);
    const s = await runPlanClock(deps(table, []), config);
    expect(s.trialsEnded).toBe(1);
    expect(table.row('tenant-old')!.version).toBe(1);
  });

  it('one tenant failing does not stop the others, and the run reports the failure', async () => {
    const table = fakeTable([trialStartedDaysAgo('tenant-bad', 60), trialStartedDaysAgo('tenant-good', 60)], { failUpdateFor: 'tenant-bad' });
    const s = await runPlanClock(deps(table, []), config);
    expect(s.trialsEnded).toBe(1);
    expect(s.failures).toEqual([expect.stringContaining('tenant-bad')]);
    expect(table.row('tenant-good')!.lifecycleState).toBe('active');
  });

  it('a failed emit keeps the event in the outbox, and the next run sends it once', async () => {
    const table = fakeTable([trialStartedDaysAgo('tenant-end', 60)]);
    const first = await runPlanClock(deps(table, [], true), config);
    expect(first).toMatchObject({ trialsEnded: 1, eventsSent: 0, eventsPending: 1 });
    expect(first.failures).toEqual([expect.stringContaining('bus down')]);
    const outbox = table.all().filter((r) => String(r.sk).startsWith('OUTBOX#'));
    expect(outbox).toEqual([expect.objectContaining({ pk: 'tenant-end', gsi1pk: 'PLAN_OUTBOX', detailType: PLAN_LIFECYCLE_CHANGED })]);

    const emitted: PlanEvent[] = [];
    const second = await runPlanClock(deps(table, emitted), config);
    expect(second).toMatchObject({ trialsEnded: 0, eventsSent: 1, eventsPending: 0, failures: [] });
    expect(emitted).toEqual([{ detailType: PLAN_LIFECYCLE_CHANGED, detail: expect.objectContaining({ tenantId: 'tenant-end', to: 'active', eventId: outbox[0].detail.eventId }) }]);
    expect(table.all().some((r) => String(r.sk).startsWith('OUTBOX#'))).toBe(false);
    const deletes = table.sent.filter((c) => c.name === 'DeleteCommand');
    expect(deletes.length).toBeGreaterThan(0);
    for (const d of deletes) expect(d.input).toMatchObject({ ConditionExpression: 'begins_with(sk, :o)', ExpressionAttributeValues: { ':o': 'OUTBOX#' } });

    const third: PlanEvent[] = [];
    await runPlanClock(deps(table, third), config);
    expect(third).toEqual([]);
  });

  it('a sent event whose outbox row could not be deleted is reported and sent again with the same eventId', async () => {
    const table = fakeTable([trialStartedDaysAgo('tenant-end', 60)], { failDelete: true });
    const emitted: PlanEvent[] = [];
    const first = await runPlanClock(deps(table, emitted), config);
    expect(first.eventsSent).toBe(1);
    expect(first.failures).toEqual([expect.stringContaining('outbox-delete tenant-end')]);
    await runPlanClock(deps(table, emitted), config);
    expect(emitted).toHaveLength(2);
    expect(emitted[0].detail.eventId).toBe(emitted[1].detail.eventId);
  });

  it('the outbox row is written in the same transaction as the transition and the warning', async () => {
    const table = fakeTable([trialStartedDaysAgo('tenant-end', 60), trialStartedDaysAgo('tenant-soon', 58)]);
    await runPlanClock(deps(table, [], true), config);
    const txs = table.sent.filter((c) => c.name === 'TransactWriteCommand');
    expect(txs).toHaveLength(2);
    for (const tx of txs) {
      expect(tx.input.TransactItems.some((i: any) => String(i.Put?.Item.sk).startsWith('OUTBOX#'))).toBe(true);
    }
  });

  it('an overdue plan becomes read-only on its read-only day, not before', async () => {
    const overdue = (tenantId: string, readonlyFrom: string): Row => ({
      pk: tenantId, sk: 'PLAN', planCode: 'PAID', lifecycleState: 'overdue', readonlyFrom, version: 4,
      gsi1pk: 'LIFECYCLE#overdue', gsi1sk: `${readonlyFrom}#${tenantId}`,
    });
    const table = fakeTable([overdue('tenant-due', TODAY), overdue('tenant-notyet', addDays(TODAY, 1))]);
    const emitted: PlanEvent[] = [];
    const s = await runPlanClock(deps(table, emitted), config);
    expect(s.madeReadonly).toBe(1);
    expect(table.row('tenant-due')).toMatchObject({ lifecycleState: 'readonly', readonlySince: TODAY, version: 5 });
    expect(table.row('tenant-due')!.gsi1pk).toBeUndefined();
    expect(table.row('tenant-notyet')!.lifecycleState).toBe('overdue');
    expect(emitted).toEqual([{ detailType: PLAN_LIFECYCLE_CHANGED, detail: expect.objectContaining({ tenantId: 'tenant-due', from: 'overdue', to: 'readonly' }) }]);
  });

  it('only ever queries GSI1 (no scan)', async () => {
    const table = fakeTable([trialStartedDaysAgo('tenant-end', 60)]);
    await runPlanClock(deps(table, []), config);
    const reads = table.sent.filter((c) => !['UpdateCommand', 'TransactWriteCommand', 'DeleteCommand'].includes(c.name));
    expect(reads.every((c) => c.name === 'QueryCommand' && c.input.IndexName === 'GSI1')).toBe(true);
  });
});
