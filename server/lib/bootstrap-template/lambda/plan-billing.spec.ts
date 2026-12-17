import {
  addYear, billingConfigFromEnv, billingRow, draftDueInvoices, fiscalYearLabel, invoiceAmount, invoiceNumber, amendInvoice, issueInvoice,
  listInvoices, markPaid, upgradeToPaid, voidInvoice, type BillingDeps, type BillingSummary,
} from './plan-billing';
import { runPlanClock } from './plan-clock';
import { addDays, trialPlanRow } from './plan-rows';

// 18:20 UTC on 16 Dec is 00:05 on 17 Dec in Nepal.
const NOW = new Date('2026-12-16T18:20:00.000Z');
const TODAY = '2026-12-17';
const T = '0f8fad5b-d9cb-469f-a165-70867728950e';

type Row = Record<string, any>;
const ccf = () => Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' });

/** In-memory platform table with the condition, update and query forms the billing code uses; transactions are all or nothing. */
function fakeTable(rows: Row[]) {
  const byKey = new Map(rows.map((r) => [`${r.pk}|${r.sk}`, structuredClone(r)]));
  const resolve = (token: string, names: Record<string, string> = {}) => names[token] ?? token;
  const holds = (row: Row | undefined, cond: string | undefined, names: Record<string, string>, values: Record<string, unknown>) => {
    if (!cond) return true;
    return cond.split(' AND ').every((term) => {
      const missing = /^attribute_not_exists\((.+)\)$/.exec(term);
      if (missing) return !row || row[resolve(missing[1], names)] === undefined;
      const [lhs, rhs] = term.split(' = ');
      return !!row && row[resolve(lhs, names)] === values[rhs];
    });
  };
  const apply = (row: Row, expr: string, names: Record<string, string>, values: Record<string, unknown>) => {
    const [setPart, removePart] = expr.replace(/^SET /, '').split(' REMOVE ');
    for (const a of setPart.split(', ')) {
      const [lhs, rhs] = a.split(' = ');
      row[resolve(lhs, names)] = values[rhs];
    }
    for (const f of (removePart ?? '').split(', ').filter(Boolean)) delete row[f];
  };
  const ddb = {
    send: async (cmd: any) => {
      const name = cmd.constructor.name;
      const input = cmd.input;
      if (name === 'GetCommand') {
        const r = byKey.get(`${input.Key.pk}|${input.Key.sk}`);
        return { Item: r ? structuredClone(r) : undefined };
      }
      if (name === 'QueryCommand') {
        const v = input.ExpressionAttributeValues;
        const items = input.IndexName === 'GSI1'
          ? [...byKey.values()].filter((r) => r.gsi1pk === v[':pk'] && (v[':before'] === undefined || r.gsi1sk < v[':before']))
          : [...byKey.values()].filter((r) => r.pk === v[':pk'] && r.sk >= v[':from'] && r.sk <= v[':to']);
        return { Items: items.map((r) => structuredClone(r)) };
      }
      if (name === 'TransactWriteCommand') {
        for (const item of input.TransactItems) {
          const op = item.Update ?? item.Put;
          const key = item.Update ? item.Update.Key : { pk: item.Put.Item.pk, sk: item.Put.Item.sk };
          if (!holds(byKey.get(`${key.pk}|${key.sk}`), op.ConditionExpression, op.ExpressionAttributeNames ?? {}, op.ExpressionAttributeValues ?? {})) throw ccf();
        }
        for (const item of input.TransactItems) {
          if (item.Put) { byKey.set(`${item.Put.Item.pk}|${item.Put.Item.sk}`, structuredClone(item.Put.Item)); continue; }
          const u = item.Update;
          const k = `${u.Key.pk}|${u.Key.sk}`;
          const row = byKey.get(k) ?? { ...u.Key };
          apply(row, u.UpdateExpression, u.ExpressionAttributeNames ?? {}, u.ExpressionAttributeValues ?? {});
          byKey.set(k, row);
        }
        return {};
      }
      if (name === 'DeleteCommand') { byKey.delete(`${input.Key.pk}|${input.Key.sk}`); return {}; }
      throw new Error(`unexpected ${name}`);
    },
  };
  return {
    ddb,
    row: (pk: string, sk: string) => byKey.get(`${pk}|${sk}`),
    all: () => [...byKey.values()],
    seed: (r: Row) => byKey.set(`${r.pk}|${r.sk}`, structuredClone(r)),
  };
}

let idSeq = 0;
function deps(table: ReturnType<typeof fakeTable>, logs: string[] = [], now = NOW): BillingDeps {
  return { ddb: table.ddb, table: 'edforge-platform-basic', now: () => now, newId: () => `id-${++idSeq}`, log: (m) => logs.push(m) };
}
const emptySummary = (): BillingSummary => ({ invoicesDrafted: 0, periodsClosedFree: 0, periodsPendingPrice: 0, draftsIncomplete: 0, skipped: 0, failures: [] });

/** One snapshot of `n` students on every day of the year from `start`, plus `extra` overrides. */
function everyDay(start: string, n: number, extra: Record<string, number> = {}): Record<string, number> {
  const out: Record<string, number> = {};
  for (let d = start; d < addYear(start); d = addDays(d, 1)) out[d] = n;
  return { ...out, ...extra };
}
const P = { from: '2026-01-01', to: '2027-01-01' };

/** A paid school whose billing year started `startsOn`, with one USAGE row per given day. */
function paidSchool(startsOn: string, counts: Record<string, number>): Row[] {
  const usage = Object.entries(counts).map(([day, n]) => ({ pk: T, sk: `USAGE#${day}`, activeStudents: n, asOf: `${day}T20:00:00.000Z` }));
  return [
    { pk: T, sk: 'PLAN', planCode: 'PAID', lifecycleState: 'active', version: 3 },
    billingRow(T, startsOn, new Date('2025-01-01T00:00:00Z'), 'owner:shoaib'),
    ...usage,
  ];
}

describe('config and calendar helpers', () => {
  it('reads a whole-rupee price and free students; anything else is unset', () => {
    expect(billingConfigFromEnv({ PLAN_PRICE_PER_STUDENT_NPR: '150', PLAN_FREE_STUDENTS: '50' })).toEqual({ pricePerStudentNpr: 150, freeStudents: 50 });
    expect(billingConfigFromEnv({})).toEqual({ pricePerStudentNpr: undefined, freeStudents: 0 });
    expect(billingConfigFromEnv({ PLAN_PRICE_PER_STUDENT_NPR: '150.50' }).pricePerStudentNpr).toBeUndefined();
    expect(billingConfigFromEnv({ PLAN_PRICE_PER_STUDENT_NPR: '0' }).pricePerStudentNpr).toBeUndefined();
    expect(billingConfigFromEnv({ PLAN_PRICE_PER_STUDENT_NPR: '-5', PLAN_FREE_STUDENTS: 'x' })).toEqual({ pricePerStudentNpr: undefined, freeStudents: 0 });
  });

  it('a billing year is one calendar year, 29 Feb rolls to 1 Mar', () => {
    expect(addYear('2026-12-17')).toBe('2027-12-17');
    expect(addYear('2028-02-29')).toBe('2029-03-01');
  });

  it('labels the Nepal fiscal year from 1 Shrawan and numbers invoices without gaps', () => {
    expect(fiscalYearLabel({ year: 2083, month: 4 })).toBe('2083-84');
    expect(fiscalYearLabel({ year: 2083, month: 9 })).toBe('2083-84');
    expect(fiscalYearLabel({ year: 2084, month: 3 })).toBe('2083-84');
    expect(fiscalYearLabel({ year: 2099, month: 5 })).toBe('2099-00');
    expect(invoiceNumber('2083-84', 7)).toBe('EF/2083-84/0007');
  });
});

describe('invoiceAmount', () => {
  it('charges the peak single day, not the sum of everyone who ever enrolled', () => {
    // Term one 120 students, 20 leave, 30 new join in term three: never more than 130 on one day.
    const a = invoiceAmount([
      { day: '2026-01-10', activeStudents: 120 }, { day: '2026-05-01', activeStudents: 100 }, { day: '2026-09-01', activeStudents: 130 },
    ], 150, 0, P)!;
    expect(a).toEqual({ peakActiveStudents: 130, peakOn: '2026-09-01', snapshotDays: 3, periodDays: 365, coverageComplete: false, freeStudents: 0, billableStudents: 130, pricePerStudentNpr: 150, amountNpr: 19500 });
  });

  it('a readmitted student is one student on any day, so the peak does not count them twice', () => {
    // Withdrawn (count drops 1), readmitted (count back): the day counts are what the nightly job saw.
    const a = invoiceAmount([{ day: '2026-02-01', activeStudents: 80 }, { day: '2026-03-01', activeStudents: 79 }, { day: '2026-04-01', activeStudents: 80 }], 150, 0, P)!;
    expect(a.peakActiveStudents).toBe(80);
    expect(a.peakOn).toBe('2026-02-01');
  });

  it('takes the free students off and never goes below zero; whole rupees only', () => {
    expect(invoiceAmount([{ day: '2026-02-01', activeStudents: 70 }], 150, 50, P)).toMatchObject({ billableStudents: 20, amountNpr: 3000 });
    expect(invoiceAmount([{ day: '2026-02-01', activeStudents: 40 }], 150, 50, P)).toMatchObject({ billableStudents: 0, amountNpr: 0 });
    expect(Number.isInteger(invoiceAmount([{ day: '2026-02-01', activeStudents: 333 }], 149, 0, P)!.amountNpr)).toBe(true);
    expect(() => invoiceAmount([], 150.5, 0, P)).toThrow('whole number');
  });

  it('no snapshot at all is unknown, not zero; malformed counts are ignored', () => {
    expect(invoiceAmount([], 150, 0, P)).toBeNull();
    expect(invoiceAmount([{ day: '2026-01-01', activeStudents: -1 }, { day: '2026-01-02', activeStudents: 2.5 }], 150, 0, P)).toBeNull();
  });
});

describe('draftDueInvoices', () => {
  const config = { pricePerStudentNpr: 150, freeStudents: 0 };

  it('drafts the invoice when the billing year ends and starts the next year, with an audit row', async () => {
    const start = addDays(TODAY, -365);
    const table = fakeTable(paidSchool(start, everyDay(start, 90, { [addDays(start, 200)]: 140, [addDays(start, 300)]: 135, [TODAY]: 999 })));
    const s = emptySummary();
    await draftDueInvoices(deps(table), config, s);

    expect(s).toMatchObject({ invoicesDrafted: 1, failures: [] });
    const inv = table.row(T, `INVOICE#${start}`)!;
    expect(inv).toMatchObject({
      kind: 'PLAN_INVOICE', status: 'draft', currency: 'NPR', periodStartsOn: start, periodEndsOn: TODAY,
      peakActiveStudents: 140, peakOn: addDays(start, 200), snapshotDays: 365, periodDays: 365, coverageComplete: true, billableStudents: 140, pricePerStudentNpr: 150, amountNpr: 21000,
      draftedOn: TODAY, gsi1pk: 'PLAN_INVOICE#draft', gsi1sk: `${TODAY}#${T}`, version: 1,
    });
    // The snapshot of the day the year ends belongs to the next year.
    expect(inv.peakActiveStudents).not.toBe(999);
    expect(table.row(T, 'BILLING')).toMatchObject({ periodStartsOn: TODAY, periodEndsOn: addYear(TODAY), gsi1sk: `${addYear(TODAY)}#${T}`, version: 2 });
    expect(table.all().filter((r) => String(r.sk).startsWith('AUDIT#'))).toEqual([expect.objectContaining({ kind: 'BILLING_YEAR_CLOSED', amountNpr: 21000 })]);
  });

  it('does nothing before the year ends', async () => {
    const table = fakeTable(paidSchool(addDays(TODAY, -364), { [addDays(TODAY, -10)]: 50 }));
    const s = emptySummary();
    await draftDueInvoices(deps(table), config, s);
    expect(s.invoicesDrafted).toBe(0);
    expect(table.all().some((r) => String(r.sk).startsWith('INVOICE#'))).toBe(false);
  });

  it('runs twice on the same day without a second invoice', async () => {
    const start = addDays(TODAY, -365);
    const table = fakeTable(paidSchool(start, { [addDays(start, 5)]: 60 }));
    await draftDueInvoices(deps(table), config, emptySummary());
    const s = emptySummary();
    await draftDueInvoices(deps(table), config, s);
    expect(s.invoicesDrafted).toBe(0);
    expect(table.all().filter((r) => String(r.sk).startsWith('INVOICE#'))).toHaveLength(1);
  });

  it('without a price: no invoice, the year stays due, one info line, not a failure', async () => {
    const start = addDays(TODAY, -365);
    const table = fakeTable(paidSchool(start, { [addDays(start, 5)]: 60 }));
    const logs: string[] = [];
    const s = emptySummary();
    await draftDueInvoices(deps(table, logs), { pricePerStudentNpr: undefined, freeStudents: 0 }, s);
    expect(s).toMatchObject({ invoicesDrafted: 0, periodsPendingPrice: 1, failures: [] });
    expect(logs).toEqual([expect.stringContaining('PLAN_PRICE_PER_STUDENT_NPR is not set')]);
    expect(table.row(T, 'BILLING')).toMatchObject({ periodStartsOn: start, version: 1 });

    // The first run after the price is set drafts it.
    const later = emptySummary();
    await draftDueInvoices(deps(table), config, later);
    expect(later.invoicesDrafted).toBe(1);
  });

  it('a fully counted year at or under the free students closes with no invoice', async () => {
    const start = addDays(TODAY, -365);
    const table = fakeTable(paidSchool(start, everyDay(start, 40, { [addDays(start, 5)]: 45 })));
    const s = emptySummary();
    await draftDueInvoices(deps(table), { pricePerStudentNpr: 150, freeStudents: 50 }, s);
    expect(s).toMatchObject({ invoicesDrafted: 0, periodsClosedFree: 1 });
    expect(table.all().some((r) => String(r.sk).startsWith('INVOICE#'))).toBe(false);
    expect(table.row(T, 'BILLING')!.periodStartsOn).toBe(TODAY);
  });

  it('a partly counted year under the free students is a 0 draft for review, not a free close, and cannot be issued', async () => {
    const start = addDays(TODAY, -365);
    const table = fakeTable(paidSchool(start, { [addDays(start, 5)]: 45 }));
    const logs: string[] = [];
    const s = emptySummary();
    await draftDueInvoices(deps(table, logs), { pricePerStudentNpr: 150, freeStudents: 50 }, s);
    expect(s).toMatchObject({ invoicesDrafted: 1, periodsClosedFree: 0, draftsIncomplete: 1, failures: [] });
    const sk = `INVOICE#${start}`;
    expect(table.row(T, sk)).toMatchObject({ status: 'draft', amountNpr: 0, coverageComplete: false, snapshotDays: 1 });
    expect(table.all().find((r) => r.kind === 'BILLING_YEAR_CLOSED')).toMatchObject({ invoiceSk: sk });
    expect(logs.some((l) => l.includes('within the free allowance'))).toBe(true);
    await expect(issueInvoice(deps(table), T, sk, 'shoaib', '2083-84', 30, { acceptIncompleteCoverage: true })).rejects.toThrow('charges 0');
  });

  it('the owner amends a flagged draft with the checked peak: recomputed, audited, issuable; never below the counted peak', async () => {
    const start = addDays(TODAY, -365);
    const table = fakeTable(paidSchool(start, { [addDays(start, 5)]: 45 }));
    await draftDueInvoices(deps(table), { pricePerStudentNpr: 150, freeStudents: 50 }, emptySummary());
    const sk = `INVOICE#${start}`;
    await expect(amendInvoice(deps(table), T, sk, 'shoaib', 44, 'register count')).rejects.toThrow('below the counted peak 45');
    await expect(amendInvoice(deps(table), T, sk, 'shoaib', 80, ' ')).rejects.toThrow('reason');
    await expect(amendInvoice(deps(table), T, sk, 'shoaib', 80.5, 'x')).rejects.toThrow('whole number');
    expect(await amendInvoice(deps(table), T, sk, 'shoaib', 80, 'admission register peak in Baisakh')).toEqual({ amountNpr: 4500, billableStudents: 30 });
    expect(table.row(T, sk)).toMatchObject({
      status: 'draft', peakActiveStudents: 80, billableStudents: 30, amountNpr: 4500, coverageComplete: true,
      countedPeakActiveStudents: 45, peakStatedBy: 'owner:shoaib', version: 2,
    });
    expect(table.all().find((r) => r.kind === 'PLAN_INVOICE_AMENDED')).toMatchObject({
      by: 'owner:shoaib', before: { peakActiveStudents: 45, amountNpr: 0, coverageComplete: false }, after: { peakActiveStudents: 80, amountNpr: 4500 }, snapshotDays: 1,
    });
    // A second amendment still checks against the clock's count, not the first amendment.
    await amendInvoice(deps(table), T, sk, 'shoaib', 60, 'recount');
    expect(table.row(T, sk)).toMatchObject({ peakActiveStudents: 60, countedPeakActiveStudents: 45, amountNpr: 1500 });
    await issueInvoice(deps(table), T, sk, 'shoaib', '2083-84');
    expect(table.row(T, sk)!.status).toBe('issued');
    await expect(amendInvoice(deps(table), T, sk, 'shoaib', 90, 'late')).rejects.toThrow('only a draft can be amended');
  });

  it('a year with no snapshot is a failure (the count job did not run) and stays due', async () => {
    const start = addDays(TODAY, -365);
    const table = fakeTable(paidSchool(start, {}));
    const s = emptySummary();
    await draftDueInvoices(deps(table), config, s);
    expect(s.failures).toEqual([expect.stringContaining('no active-student snapshot')]);
    expect(table.row(T, 'BILLING')!.periodStartsOn).toBe(start);
  });

  it('a billing row that moved since it was read is skipped, not overwritten', async () => {
    const start = addDays(TODAY, -365);
    const table = fakeTable(paidSchool(start, { [addDays(start, 5)]: 60 }));
    const real = table.ddb.send;
    table.ddb.send = async (cmd: any) => {
      if (cmd.constructor.name === 'TransactWriteCommand') table.row(T, 'BILLING')!.version = 9;
      return real(cmd);
    };
    const s = emptySummary();
    await draftDueInvoices(deps(table), config, s);
    expect(s).toMatchObject({ invoicesDrafted: 0, skipped: 1, failures: [] });
  });
});

describe('snapshot coverage', () => {
  it('a week of missing days is still complete; more is not', () => {
    const start = '2026-01-01';
    const days = Object.entries(everyDay(start, 10)).map(([day, activeStudents]) => ({ day, activeStudents }));
    const p = { from: start, to: addYear(start) };
    expect(invoiceAmount(days.slice(7), 150, 0, p)).toMatchObject({ snapshotDays: 358, periodDays: 365, coverageComplete: true });
    expect(invoiceAmount(days.slice(8), 150, 0, p)).toMatchObject({ snapshotDays: 357, coverageComplete: false });
  });

  it('a year drafted after its oldest snapshots expired is flagged, logged, and cannot be issued without accepting it', async () => {
    const start = addDays(TODAY, -400);
    // The price was set late: the first 35 days of the year have passed their 400-day expiry.
    const table = fakeTable(paidSchool(start, Object.fromEntries(Object.entries(everyDay(start, 80, { [addDays(start, 100)]: 95 })).filter(([d]) => d >= addDays(start, 35)))));
    table.row(T, 'BILLING')!.gsi1sk = `${addYear(start)}#${T}`;
    const logs: string[] = [];
    const s = emptySummary();
    await draftDueInvoices(deps(table, logs), { pricePerStudentNpr: 150, freeStudents: 0 }, s);
    expect(s).toMatchObject({ invoicesDrafted: 1, draftsIncomplete: 1, failures: [] });
    const sk = `INVOICE#${start}`;
    expect(table.row(T, sk)).toMatchObject({ coverageComplete: false, snapshotDays: 330, periodDays: 365 });
    expect(logs.some((l) => l.includes('covers 330 of 365 days'))).toBe(true);

    await expect(issueInvoice(deps(table), T, sk, 'shoaib', '2083-84')).rejects.toThrow('accept-incomplete-coverage');
    await issueInvoice(deps(table), T, sk, 'shoaib', '2083-84', 30, { acceptIncompleteCoverage: true });
    expect(table.row(T, sk)!.status).toBe('issued');
    expect(table.all().find((r) => r.kind === 'PLAN_INVOICE_ISSUED')).toMatchObject({ acceptedIncompleteCoverage: true, snapshotDays: 330 });
  });
});

describe('runPlanClock with billing', () => {
  it('drafts invoices in the nightly run and reports them; a missing price does not fail the run', async () => {
    const start = addDays(TODAY, -365);
    const priced = fakeTable(paidSchool(start, { [addDays(start, 5)]: 60 }));
    const s = await runPlanClock({ ...deps(priced), emit: async () => undefined }, { trialWarningDays: 7, billing: { pricePerStudentNpr: 150, freeStudents: 0 } });
    expect(s).toMatchObject({ invoicesDrafted: 1, failures: [] });

    const unpriced = fakeTable(paidSchool(start, { [addDays(start, 5)]: 60 }));
    const u = await runPlanClock({ ...deps(unpriced), emit: async () => undefined }, { trialWarningDays: 7 });
    expect(u).toMatchObject({ invoicesDrafted: 0, periodsPendingPrice: 1, failures: [] });
  });
});

describe('owner actions', () => {
  it('upgrade during a trial keeps the trial free: billing starts on the trial end day, no cap, trial sweep stops', async () => {
    const plan = trialPlanRow(T, new Date(Date.parse(`${TODAY}T06:00:00Z`) - 20 * 86_400_000), 60);
    const table = fakeTable([plan]);
    const out = await upgradeToPaid(deps(table), T, 'shoaib');
    expect(out).toEqual({ periodStartsOn: plan.trialEndsOn, periodEndsOn: addYear(plan.trialEndsOn as string) });
    const p = table.row(T, 'PLAN')!;
    expect(p).toMatchObject({ planCode: 'PAID', lifecycleState: 'active', version: 2, updatedBy: 'owner:shoaib' });
    expect(p.gsi1pk).toBeUndefined();
    expect(table.row(T, 'BILLING')).toMatchObject({ gsi1pk: 'BILLING#due', gsi1sk: `${addYear(plan.trialEndsOn as string)}#${T}` });
    expect(table.all().filter((r) => String(r.sk).startsWith('AUDIT#'))).toEqual([expect.objectContaining({ kind: 'PLAN_TRANSITION', by: 'owner:shoaib' })]);
  });

  it('upgrade from the free plan removes the cap and bills from today; twice is refused', async () => {
    const table = fakeTable([{ pk: T, sk: 'PLAN', planCode: 'FREE', lifecycleState: 'active', activeStudentCap: 50, version: 2 }]);
    expect(await upgradeToPaid(deps(table), T, 'shoaib')).toEqual({ periodStartsOn: TODAY, periodEndsOn: addYear(TODAY) });
    expect(table.row(T, 'PLAN')!.activeStudentCap).toBeUndefined();
    await expect(upgradeToPaid(deps(table), T, 'shoaib')).rejects.toThrow('already on the paid plan');
  });

  it('refuses an e-mail as actor, a missing plan row and a suspended plan', async () => {
    await expect(upgradeToPaid(deps(fakeTable([])), T, 'a@b.np')).rejects.toThrow('short name');
    await expect(upgradeToPaid(deps(fakeTable([])), T, 'shoaib')).rejects.toThrow('no plan row');
    await expect(upgradeToPaid(deps(fakeTable([{ pk: T, sk: 'PLAN', planCode: 'FREE', lifecycleState: 'suspended', version: 1 }])), T, 'shoaib')).rejects.toThrow('suspended');
  });

  async function drafted() {
    const start = addDays(TODAY, -365);
    const table = fakeTable(paidSchool(start, everyDay(start, 60)));
    await draftDueInvoices(deps(table), { pricePerStudentNpr: 150, freeStudents: 0 }, emptySummary());
    return { table, sk: `INVOICE#${start}` };
  }

  it('lists drafts, issues with gap-free numbers and a due date, then marks paid', async () => {
    const { table, sk } = await drafted();
    expect((await listInvoices(deps(table), 'draft')).map((i) => i.sk)).toEqual([sk]);

    const issued = await issueInvoice(deps(table), T, sk, 'shoaib', '2083-84');
    expect(issued).toEqual({ invoiceNumber: 'EF/2083-84/0001', issuedOn: TODAY, dueOn: addDays(TODAY, 30) });
    expect(table.row('PLATFORM#SEQ', 'INVOICE#2083-84')).toMatchObject({ next: 2 });
    expect(table.row(T, sk)).toMatchObject({ status: 'issued', gsi1pk: 'PLAN_INVOICE#issued', version: 2 });
    expect(await listInvoices(deps(table), 'draft')).toEqual([]);
    await expect(issueInvoice(deps(table), T, sk, 'shoaib', '2083-84')).rejects.toThrow('only a draft');

    await expect(markPaid(deps(table), T, sk, 'shoaib', { method: 'cash', paidOn: addDays(TODAY, 1) })).rejects.toThrow('not in the future');
    await expect(markPaid(deps(table), T, sk, 'shoaib', { method: 'card' as never, paidOn: TODAY })).rejects.toThrow('payment method');
    await markPaid(deps(table), T, sk, 'shoaib', { method: 'bank', paidOn: TODAY, reference: 'NIC Asia txn 4411' });
    const paid = table.row(T, sk)!;
    expect(paid).toMatchObject({ status: 'paid', paidOn: TODAY, paymentMethod: 'bank', paymentReference: 'NIC Asia txn 4411', version: 3 });
    expect(paid.gsi1pk).toBeUndefined();
    await expect(markPaid(deps(table), T, sk, 'shoaib', { method: 'cash', paidOn: TODAY })).rejects.toThrow('only an issued');
    const kinds = table.all().filter((r) => String(r.sk).startsWith('AUDIT#')).map((r) => r.kind);
    expect(kinds).toEqual(expect.arrayContaining(['PLAN_INVOICE_ISSUED', 'PLAN_INVOICE_PAID']));
  });

  it('the second invoice of the fiscal year takes the next number', async () => {
    const { table, sk } = await drafted();
    const other = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
    table.seed({ ...table.row(T, sk), pk: other });
    await issueInvoice(deps(table), T, sk, 'shoaib', '2083-84');
    expect((await issueInvoice(deps(table), other, sk, 'shoaib', '2083-84')).invoiceNumber).toBe('EF/2083-84/0002');
  });

  it('voids a draft or an issued invoice with a reason; a paid one cannot be voided', async () => {
    const { table, sk } = await drafted();
    await expect(voidInvoice(deps(table), T, sk, 'shoaib', ' ')).rejects.toThrow('reason');
    await issueInvoice(deps(table), T, sk, 'shoaib', '2083-84');
    await voidInvoice(deps(table), T, sk, 'shoaib', 'duplicate test records inflated the peak');
    expect(table.row(T, sk)).toMatchObject({ status: 'void', invoiceNumber: 'EF/2083-84/0001', voidReason: 'duplicate test records inflated the peak' });
    expect(table.row(T, sk)!.gsi1pk).toBeUndefined();
    await expect(voidInvoice(deps(table), T, sk, 'shoaib', 'again')).rejects.toThrow('only a draft or issued');
  });

  it('refuses a key that is not an invoice and a bad fiscal year', async () => {
    const { table, sk } = await drafted();
    await expect(markPaid(deps(table), T, 'PLAN', 'shoaib', { method: 'cash', paidOn: TODAY })).rejects.toThrow('must start with INVOICE#');
    await expect(issueInvoice(deps(table), T, sk, 'shoaib', '2083')).rejects.toThrow('fiscal year');
  });
});
