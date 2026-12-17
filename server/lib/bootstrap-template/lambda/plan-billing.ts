/**
 * #1860 — yearly platform invoices for schools on the paid plan, in whole
 * Nepali rupees. Storage design: docs/architecture/signup-billing-storage.md
 * section 3.3.
 *
 * A school becomes billable when the owner moves it to the paid plan
 * (`upgradeToPaid`, run from scripts/billing/invoices.ts). That writes a
 * `{tenantId}/BILLING` row holding the current billing year. The plan clock
 * runs `draftDueInvoices` every night: when a billing year has ended it takes
 * the PEAK daily active-student snapshot of that year (`USAGE#{day}` rows, one
 * count of distinct students per day, so a readmitted student never counts
 * twice), puts a DRAFT invoice, and starts the next year, in one transaction.
 * Nothing reaches the school from a draft: the owner reviews it, then issues
 * it (which assigns the invoice number) and later marks it paid, or voids it.
 * There is no payment gateway; payment is cash, bank transfer or cheque.
 *
 * The price per student is configuration (owner decision #1952). Without it no
 * invoice is drafted: the ended year stays due, one info line is logged, and
 * the run does not fail, so the errors alarm stays quiet. The first run after
 * the price is set drafts it; a year whose daily snapshots are incomplete
 * (more than a week missing, for example because the price was set so late
 * that the oldest snapshots passed their 400-day expiry) is drafted with
 * `coverageComplete: false` and cannot be issued unless the owner accepts it.
 */
import { GetCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { addDays, nepalDay } from './plan-rows';

export const BILLING_SK = 'BILLING';
export const BILLING_DUE_GSI_PK = 'BILLING#due';
export const INVOICE_SK_PREFIX = 'INVOICE#';
export const INVOICE_SEQUENCE_PK = 'PLATFORM#SEQ';
export const PAYMENT_METHODS = ['cash', 'bank', 'cheque', 'other'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export type InvoiceStatus = 'draft' | 'issued' | 'paid' | 'void';
export const DEFAULT_DUE_DAYS = 30;
/**
 * Missing daily snapshots a year may have and still count as fully covered:
 * a week of missed nightly counts. More than that (a broken count job, or a
 * year drafted so late that its first snapshots passed their 400-day expiry)
 * makes the draft `coverageComplete: false`, and it cannot be issued without
 * the owner accepting it explicitly, so a partial-year peak is never billed
 * by accident.
 */
export const MAX_MISSING_SNAPSHOT_DAYS = 7;

export interface BillingConfig {
  /** Whole rupees per billable student per year; undefined when not configured. */
  pricePerStudentNpr?: number;
  /** Students a paid school is not charged for (#1952); 0 when not configured. */
  freeStudents: number;
}

export interface BillingDeps {
  ddb: { send(command: unknown): Promise<any> };
  table: string;
  now(): Date;
  newId(): string;
  log(message: string): void;
}

export interface BillingSummary {
  invoicesDrafted: number;
  /** Billing years closed with nothing to charge (peak at or under the free students). */
  periodsClosedFree: number;
  /** Ended billing years left due because the price is not configured. */
  periodsPendingPrice: number;
  /** Drafts whose year has more than a week of missing snapshots (owner must accept the coverage to issue). */
  draftsIncomplete: number;
  skipped: number;
  failures: string[];
}

const WHOLE = /^\d+$/;

/** Reads the price and free students from the environment. Anything not a whole number is unset; a price of 0 is unset. */
export function billingConfigFromEnv(env: NodeJS.ProcessEnv): BillingConfig {
  const priceText = (env.PLAN_PRICE_PER_STUDENT_NPR ?? '').trim();
  const price = WHOLE.test(priceText) && Number(priceText) > 0 ? Number(priceText) : undefined;
  const freeText = (env.PLAN_FREE_STUDENTS ?? '').trim();
  return { pricePerStudentNpr: price, freeStudents: WHOLE.test(freeText) ? Number(freeText) : 0 };
}

/** `day` plus one calendar year, `YYYY-MM-DD` (29 Feb rolls to 1 Mar). */
export function addYear(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d.toISOString().slice(0, 10);
}

/** The billing row of a paid school: the year `[periodStartsOn, periodEndsOn)` and the sweep key that comes due at its end. */
export function billingRow(tenantId: string, periodStartsOn: string, now: Date, actor: string): Record<string, unknown> {
  const periodEndsOn = addYear(periodStartsOn);
  return {
    pk: tenantId, sk: BILLING_SK,
    periodStartsOn, periodEndsOn,
    gsi1pk: BILLING_DUE_GSI_PK, gsi1sk: `${periodEndsOn}#${tenantId}`,
    version: 1, updatedAt: now.toISOString(), updatedBy: actor, source: 'billing',
  };
}

export interface InvoiceAmount {
  peakActiveStudents: number;
  peakOn: string;
  snapshotDays: number;
  /** Days in the billing year; with `snapshotDays` it shows how much of the year the peak was taken over. */
  periodDays: number;
  coverageComplete: boolean;
  freeStudents: number;
  billableStudents: number;
  pricePerStudentNpr: number;
  amountNpr: number;
}

/**
 * The charge for one billing year from its daily snapshots: the highest single
 * day's count, less the free students, times the price. Whole rupees only.
 * Null when the year has no snapshot at all (the count job never ran: a fault,
 * not a zero).
 */
export function invoiceAmount(
  snapshots: { day: string; activeStudents: number }[], price: number, freeStudents: number, period: { from: string; to: string },
): InvoiceAmount | null {
  if (!Number.isInteger(price) || price <= 0) throw new Error('price must be a positive whole number of rupees');
  if (!Number.isInteger(freeStudents) || freeStudents < 0) throw new Error('free students must be a whole number');
  const valid = snapshots.filter((s) => Number.isInteger(s.activeStudents) && s.activeStudents >= 0);
  if (!valid.length) return null;
  // Earliest day wins a tie, so the invoice names the first day the peak was reached.
  const peak = valid.reduce((best, s) => (s.activeStudents > best.activeStudents || (s.activeStudents === best.activeStudents && s.day < best.day) ? s : best));
  const billableStudents = Math.max(0, peak.activeStudents - freeStudents);
  const periodDays = daysBetween(period.from, period.to);
  const snapshotDays = new Set(valid.map((s) => s.day)).size;
  return {
    peakActiveStudents: peak.activeStudents,
    peakOn: peak.day,
    snapshotDays,
    periodDays,
    coverageComplete: periodDays - snapshotDays <= MAX_MISSING_SNAPSHOT_DAYS,
    freeStudents,
    billableStudents,
    pricePerStudentNpr: price,
    amountNpr: billableStudents * price,
  };
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/**
 * The daily snapshots of `[from, to)`: the `USAGE#{day}` rows in the tenant's
 * partition. The usage meter keys a row by the UTC day of the count's `asOf`
 * while billing years run on Nepal days, so a row can sit one day off at the
 * year's two edges; a peak is one day's count, so that shifts which year an
 * edge day falls in, never the count.
 */
async function snapshotsBetween(deps: BillingDeps, tenantId: string, from: string, to: string): Promise<{ day: string; activeStudents: number }[]> {
  const out: { day: string; activeStudents: number }[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const res = await deps.ddb.send(new QueryCommand({
      TableName: deps.table,
      KeyConditionExpression: 'pk = :pk AND sk BETWEEN :from AND :to',
      ExpressionAttributeValues: { ':pk': tenantId, ':from': `USAGE#${from}`, ':to': `USAGE#${addDays(to, -1)}` },
      ProjectionExpression: 'sk, activeStudents',
      ExclusiveStartKey: startKey,
    }));
    for (const r of (res.Items ?? []) as Record<string, any>[]) out.push({ day: String(r.sk).slice('USAGE#'.length), activeStudents: r.activeStudents });
    startKey = res.LastEvaluatedKey;
  } while (startKey);
  return out;
}

function isConflict(e: unknown): boolean {
  const name = (e as { name?: string })?.name;
  return name === 'ConditionalCheckFailedException' || name === 'TransactionCanceledException';
}

/**
 * Closes one ended billing year: draft invoice, next year, audit row; all or
 * nothing. A draft is written when there is something to charge, and also
 * when coverage is incomplete even at 0: a partial-year peak under the free
 * allowance may hide a real peak above it, so the owner reviews it (void it
 * if the school really stayed free) instead of the year closing as free.
 */
async function closeYear(deps: BillingDeps, row: Record<string, any>, config: BillingConfig & { pricePerStudentNpr: number }, summary: BillingSummary): Promise<void> {
  const tenantId = row.pk as string;
  const { periodStartsOn, periodEndsOn } = row as { periodStartsOn: string; periodEndsOn: string };
  const amount = invoiceAmount(
    await snapshotsBetween(deps, tenantId, periodStartsOn, periodEndsOn), config.pricePerStudentNpr, config.freeStudents, { from: periodStartsOn, to: periodEndsOn },
  );
  if (!amount) {
    summary.failures.push(`invoice ${tenantId}: no active-student snapshot between ${periodStartsOn} and ${periodEndsOn}; the year stays due`);
    return;
  }
  const now = deps.now();
  const at = now.toISOString();
  const day = nepalDay(now);
  const nextEnds = addYear(periodEndsOn);
  const invoiceSk = `${INVOICE_SK_PREFIX}${periodStartsOn}`;
  const draft = amount.amountNpr > 0 || !amount.coverageComplete;
  const items: Record<string, unknown>[] = [
    { Update: {
      TableName: deps.table,
      Key: { pk: tenantId, sk: BILLING_SK },
      ConditionExpression: '#version = :v AND periodEndsOn = :end',
      UpdateExpression: 'SET periodStartsOn = :end, periodEndsOn = :nextEnds, gsi1sk = :gsk, #version = :next, updatedAt = :at, updatedBy = :by, #source = :src',
      ExpressionAttributeNames: { '#version': 'version', '#source': 'source' },
      ExpressionAttributeValues: {
        ':v': row.version, ':end': periodEndsOn, ':nextEnds': nextEnds, ':gsk': `${nextEnds}#${tenantId}`,
        ':next': (row.version as number) + 1, ':at': at, ':by': 'system', ':src': 'plan-clock',
      },
    } },
    { Put: {
      TableName: deps.table,
      ConditionExpression: 'attribute_not_exists(pk)',
      Item: {
        pk: tenantId, sk: `AUDIT#${at}#${deps.newId()}`, kind: 'BILLING_YEAR_CLOSED',
        periodStartsOn, periodEndsOn, ...amount, invoiceSk: draft ? invoiceSk : null, by: 'system', source: 'plan-clock', at,
      },
    } },
  ];
  if (draft) {
    items.push({ Put: {
      TableName: deps.table,
      ConditionExpression: 'attribute_not_exists(pk)',
      Item: {
        pk: tenantId, sk: invoiceSk, kind: 'PLAN_INVOICE', status: 'draft' satisfies InvoiceStatus, currency: 'NPR',
        periodStartsOn, periodEndsOn, ...amount,
        draftedOn: day, version: 1, updatedAt: at, updatedBy: 'system', source: 'plan-clock',
        gsi1pk: 'PLAN_INVOICE#draft', gsi1sk: `${day}#${tenantId}`,
      },
    } });
  }
  try {
    await deps.ddb.send(new TransactWriteCommand({ TransactItems: items as never }));
  } catch (e) {
    if (isConflict(e)) { summary.skipped++; return; }
    throw e;
  }
  if (draft) summary.invoicesDrafted++;
  else summary.periodsClosedFree++;
  if (!amount.coverageComplete) {
    summary.draftsIncomplete++;
    deps.log(amount.amountNpr > 0
      ? `plan_billing.info ${tenantId} draft ${invoiceSk} covers ${amount.snapshotDays} of ${amount.periodDays} days; it cannot be issued until the owner accepts the coverage`
      : `plan_billing.info ${tenantId} draft ${invoiceSk} is 0: its partial peak (${amount.snapshotDays} of ${amount.periodDays} days) is within the free allowance; check the count: amend it with the real peak, or void it if the school stayed free`);
  }
  deps.log(JSON.stringify({ action: 'plan_billing.year_closed', tenantId, periodStartsOn, periodEndsOn, peakActiveStudents: amount.peakActiveStudents, amountNpr: amount.amountNpr }));
}

/** The plan clock's billing step: every billing year that ended on or before today. */
export async function draftDueInvoices(deps: BillingDeps, config: BillingConfig, summary: BillingSummary): Promise<void> {
  const tomorrow = addDays(nepalDay(deps.now()), 1);
  const due: Record<string, any>[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const out = await deps.ddb.send(new QueryCommand({
      TableName: deps.table, IndexName: 'GSI1',
      KeyConditionExpression: 'gsi1pk = :pk AND gsi1sk < :before',
      ExpressionAttributeValues: { ':pk': BILLING_DUE_GSI_PK, ':before': tomorrow },
      ExclusiveStartKey: startKey,
    }));
    due.push(...((out.Items ?? []) as Record<string, any>[]).filter((r) => r.sk === BILLING_SK));
    startKey = out.LastEvaluatedKey;
  } while (startKey);
  if (!due.length) return;

  if (config.pricePerStudentNpr === undefined) {
    summary.periodsPendingPrice = due.length;
    deps.log(`plan_billing.info ${due.length} ended billing year(s) not invoiced: PLAN_PRICE_PER_STUDENT_NPR is not set`);
    return;
  }
  const priced = { ...config, pricePerStudentNpr: config.pricePerStudentNpr };
  for (const row of due) {
    try {
      await closeYear(deps, row, priced, summary);
    } catch (e) {
      summary.failures.push(`invoice ${row.pk}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Owner actions (scripts/billing/invoices.ts). Each is a conditional
// transaction with an AUDIT# row; `actor` is a short name, never an e-mail.
// ---------------------------------------------------------------------------

export function assertActor(actor: string): void {
  if (!/^[A-Za-z0-9._ -]{2,40}$/.test(actor ?? '')) throw new Error('actor must be a short name (2-40 letters, digits, space, dot, dash), never an e-mail address');
}

function auditItem(deps: BillingDeps, tenantId: string, kind: string, actor: string, fields: Record<string, unknown>): Record<string, unknown> {
  const at = deps.now().toISOString();
  return { Put: {
    TableName: deps.table,
    ConditionExpression: 'attribute_not_exists(pk)',
    Item: { pk: tenantId, sk: `AUDIT#${at}#${deps.newId()}`, kind, ...fields, by: `owner:${actor}`, source: 'billing', at },
  } };
}

/**
 * Moves a school to the paid plan: no student cap, and its first billing year
 * starts today, or on its trial end day while it is still in trial (the trial
 * stays free). The plan clock stops sweeping the trial.
 */
export async function upgradeToPaid(deps: BillingDeps, tenantId: string, actor: string): Promise<{ periodStartsOn: string; periodEndsOn: string }> {
  assertActor(actor);
  const plan = (await deps.ddb.send(new GetCommand({ TableName: deps.table, Key: { pk: tenantId, sk: 'PLAN' } }))).Item as Record<string, any> | undefined;
  if (!plan) throw new Error(`no plan row for ${tenantId}`);
  if (plan.planCode === 'PAID') throw new Error(`${tenantId} is already on the paid plan`);
  if (plan.lifecycleState !== 'trial' && plan.lifecycleState !== 'active') {
    throw new Error(`${tenantId} is ${plan.lifecycleState}; only a trial or active plan can be upgraded`);
  }
  const today = nepalDay(deps.now());
  const startsOn = plan.lifecycleState === 'trial' && typeof plan.trialEndsOn === 'string' && plan.trialEndsOn > today ? plan.trialEndsOn : today;
  const billing = billingRow(tenantId, startsOn, deps.now(), `owner:${actor}`);
  const version = typeof plan.version === 'number' ? plan.version : undefined;
  await deps.ddb.send(new TransactWriteCommand({
    TransactItems: [
      { Update: {
        TableName: deps.table,
        Key: { pk: tenantId, sk: 'PLAN' },
        ConditionExpression: `planCode = :code AND lifecycleState = :state AND ${version === undefined ? 'attribute_not_exists(#version)' : '#version = :v'}`,
        UpdateExpression: 'SET planCode = :paid, lifecycleState = :active, #version = :next, updatedAt = :at, updatedBy = :by, #source = :src REMOVE activeStudentCap, gsi1pk, gsi1sk, trialWarnedOn',
        ExpressionAttributeNames: { '#version': 'version', '#source': 'source' },
        ExpressionAttributeValues: {
          ':code': plan.planCode, ':state': plan.lifecycleState, ...(version === undefined ? {} : { ':v': version }),
          ':paid': 'PAID', ':active': 'active', ':next': (version ?? 0) + 1, ':at': deps.now().toISOString(), ':by': `owner:${actor}`, ':src': 'billing',
        },
      } },
      { Put: { TableName: deps.table, ConditionExpression: 'attribute_not_exists(pk)', Item: billing } },
      auditItem(deps, tenantId, 'PLAN_TRANSITION', actor, {
        from: plan.lifecycleState, to: 'active', changes: { planCode: 'PAID', fromPlanCode: plan.planCode, billingStartsOn: startsOn },
      }),
    ] as never,
  }));
  return { periodStartsOn: billing.periodStartsOn as string, periodEndsOn: billing.periodEndsOn as string };
}

async function getInvoice(deps: BillingDeps, tenantId: string, invoiceSk: string): Promise<Record<string, any>> {
  if (!invoiceSk.startsWith(INVOICE_SK_PREFIX)) throw new Error(`invoice key must start with ${INVOICE_SK_PREFIX}`);
  const item = (await deps.ddb.send(new GetCommand({ TableName: deps.table, Key: { pk: tenantId, sk: invoiceSk } }))).Item as Record<string, any> | undefined;
  if (!item) throw new Error(`no invoice ${invoiceSk} for ${tenantId}`);
  return item;
}

function statusUpdate(deps: BillingDeps, inv: Record<string, any>, from: InvoiceStatus, actor: string, set: Record<string, unknown>, removeIndex: boolean): Record<string, unknown> {
  const names: Record<string, string> = { '#status': 'status', '#version': 'version', '#source': 'source' };
  const values: Record<string, unknown> = {
    ':from': from, ':v': inv.version, ':next': inv.version + 1, ':at': deps.now().toISOString(), ':by': `owner:${actor}`, ':src': 'billing',
  };
  const sets = ['#version = :next', 'updatedAt = :at', 'updatedBy = :by', '#source = :src'];
  Object.entries(set).forEach(([field, value], i) => {
    names[`#f${i}`] = field;
    values[`:s${i}`] = value;
    sets.push(`#f${i} = :s${i}`);
  });
  return { Update: {
    TableName: deps.table,
    Key: { pk: inv.pk, sk: inv.sk },
    ConditionExpression: '#status = :from AND #version = :v',
    UpdateExpression: `SET ${sets.join(', ')}${removeIndex ? ' REMOVE gsi1pk, gsi1sk' : ''}`,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  } };
}

/** Nepal's fiscal year label for a date's BS year and month (it starts on 1 Shrawan, BS month 4), e.g. `2083-84`. */
export function fiscalYearLabel(bs: { year: number; month: number }): string {
  const start = bs.month >= 4 ? bs.year : bs.year - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/** `EF/2083-84/0007`: the fiscal year and a gap-free number within it. */
export function invoiceNumber(fiscalYear: string, n: number): string {
  return `EF/${fiscalYear}/${String(n).padStart(4, '0')}`;
}

/**
 * Issues a reviewed draft: takes the next number of the fiscal year (no gaps:
 * the sequence moves only in the same transaction as the invoice) and sets the
 * due date. `fiscalYear` comes from the caller, which owns the BS calendar.
 */
export async function issueInvoice(
  deps: BillingDeps, tenantId: string, invoiceSk: string, actor: string, fiscalYear: string, dueDays = DEFAULT_DUE_DAYS,
  opts: { acceptIncompleteCoverage?: boolean } = {},
): Promise<{ invoiceNumber: string; issuedOn: string; dueOn: string }> {
  assertActor(actor);
  if (!/^\d{4}-\d{2}$/.test(fiscalYear)) throw new Error('fiscal year must look like 2083-84');
  if (!Number.isInteger(dueDays) || dueDays < 1 || dueDays > 120) throw new Error('due days must be a whole number from 1 to 120');
  for (let attempt = 0; attempt < 3; attempt++) {
    const inv = await getInvoice(deps, tenantId, invoiceSk);
    if (inv.status !== 'draft') throw new Error(`${invoiceSk} is ${inv.status}; only a draft can be issued`);
    if (!((inv.amountNpr as number) > 0)) {
      throw new Error(`${invoiceSk} charges 0 (a partial-year peak within the free allowance); amend it with the real peak, or void it if the school stayed free`);
    }
    if (inv.coverageComplete !== true && !opts.acceptIncompleteCoverage) {
      throw new Error(
        `${invoiceSk}: the peak was taken over ${inv.snapshotDays} of ${inv.periodDays ?? '?'} days, so it may be lower than the year's real peak. ` +
        'Void it, or issue it with --accept-incomplete-coverage if you have checked the count',
      );
    }
    const seqKey = { pk: INVOICE_SEQUENCE_PK, sk: `INVOICE#${fiscalYear}` };
    const seq = (await deps.ddb.send(new GetCommand({ TableName: deps.table, Key: seqKey }))).Item as { next?: number } | undefined;
    const n = seq?.next ?? 1;
    const issuedOn = nepalDay(deps.now());
    const dueOn = addDays(issuedOn, dueDays);
    const number = invoiceNumber(fiscalYear, n);
    try {
      await deps.ddb.send(new TransactWriteCommand({
        TransactItems: [
          { Update: {
            TableName: deps.table,
            Key: seqKey,
            ConditionExpression: seq ? '#next = :n' : 'attribute_not_exists(pk)',
            UpdateExpression: 'SET #next = :after, updatedAt = :at',
            ExpressionAttributeNames: { '#next': 'next' },
            ExpressionAttributeValues: { ...(seq ? { ':n': n } : {}), ':after': n + 1, ':at': deps.now().toISOString() },
          } },
          statusUpdate(deps, inv, 'draft', actor, {
            status: 'issued', invoiceNumber: number, fiscalYear, issuedOn, dueOn,
            gsi1pk: 'PLAN_INVOICE#issued', gsi1sk: `${dueOn}#${tenantId}#${invoiceSk}`,
          }, false),
          auditItem(deps, tenantId, 'PLAN_INVOICE_ISSUED', actor, {
            invoiceSk, invoiceNumber: number, amountNpr: inv.amountNpr, dueOn,
            ...(inv.coverageComplete !== true && { acceptedIncompleteCoverage: true, snapshotDays: inv.snapshotDays, periodDays: inv.periodDays ?? null }),
          }),
        ] as never,
      }));
      return { invoiceNumber: number, issuedOn, dueOn };
    } catch (e) {
      if (!isConflict(e)) throw e;
    }
  }
  throw new Error(`${invoiceSk}: the number sequence or the invoice kept changing; try again`);
}

/** Records the full payment of an issued invoice, received outside the system (cash, bank transfer, cheque). */
export async function markPaid(
  deps: BillingDeps, tenantId: string, invoiceSk: string, actor: string,
  payment: { method: PaymentMethod; paidOn: string; reference?: string },
): Promise<void> {
  assertActor(actor);
  if (!PAYMENT_METHODS.includes(payment.method)) throw new Error(`payment method must be one of ${PAYMENT_METHODS.join(', ')}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(payment.paidOn) || payment.paidOn > nepalDay(deps.now())) throw new Error('paid-on must be a YYYY-MM-DD date, not in the future');
  const reference = (payment.reference ?? '').trim();
  if (reference.length > 100) throw new Error('reference must be at most 100 characters');
  const inv = await getInvoice(deps, tenantId, invoiceSk);
  if (inv.status !== 'issued') throw new Error(`${invoiceSk} is ${inv.status}; only an issued invoice can be marked paid`);
  if (payment.paidOn < inv.issuedOn) throw new Error(`paid-on is before the invoice was issued (${inv.issuedOn})`);
  await deps.ddb.send(new TransactWriteCommand({
    TransactItems: [
      statusUpdate(deps, inv, 'issued', actor, {
        status: 'paid', paidOn: payment.paidOn, paymentMethod: payment.method, ...(reference ? { paymentReference: reference } : {}),
      }, true),
      auditItem(deps, tenantId, 'PLAN_INVOICE_PAID', actor, {
        invoiceSk, invoiceNumber: inv.invoiceNumber, amountNpr: inv.amountNpr, paidOn: payment.paidOn, paymentMethod: payment.method,
      }),
    ] as never,
  }));
}

/** Cancels a draft or an issued invoice. An issued one keeps its number, so the sequence has no gap. */
export async function voidInvoice(deps: BillingDeps, tenantId: string, invoiceSk: string, actor: string, reason: string): Promise<void> {
  assertActor(actor);
  const why = (reason ?? '').trim();
  if (!why || why.length > 300) throw new Error('a reason of 1 to 300 characters is required');
  const inv = await getInvoice(deps, tenantId, invoiceSk);
  if (inv.status !== 'draft' && inv.status !== 'issued') throw new Error(`${invoiceSk} is ${inv.status}; only a draft or issued invoice can be voided`);
  await deps.ddb.send(new TransactWriteCommand({
    TransactItems: [
      statusUpdate(deps, inv, inv.status, actor, { status: 'void', voidReason: why, voidedOn: nepalDay(deps.now()) }, true),
      auditItem(deps, tenantId, 'PLAN_INVOICE_VOID', actor, { invoiceSk, invoiceNumber: inv.invoiceNumber ?? null, from: inv.status, reason: why }),
    ] as never,
  }));
}

/** The most active students an owner can state for a year (a sanity bound, not a plan limit). */
const MAX_STATED_PEAK = 1_000_000;

/**
 * Corrects a draft's peak after the owner checked the year's real count (a
 * partly counted year whose snapshots expired, for example), so a flagged
 * year is billed right instead of voided. The stated peak cannot be below the
 * peak the clock counted; the amount is recomputed with the draft's own free
 * students and price; the draft then counts as fully covered, with the
 * owner's name and reason on it and on the audit row.
 */
export async function amendInvoice(deps: BillingDeps, tenantId: string, invoiceSk: string, actor: string, peak: number, reason: string): Promise<{ amountNpr: number; billableStudents: number }> {
  assertActor(actor);
  const why = (reason ?? '').trim();
  if (!why || why.length > 300) throw new Error('a reason of 1 to 300 characters is required');
  if (!Number.isInteger(peak) || peak < 0 || peak > MAX_STATED_PEAK) throw new Error(`the peak must be a whole number from 0 to ${MAX_STATED_PEAK}`);
  const inv = await getInvoice(deps, tenantId, invoiceSk);
  if (inv.status !== 'draft') throw new Error(`${invoiceSk} is ${inv.status}; only a draft can be amended`);
  const counted = (inv.countedPeakActiveStudents ?? inv.peakActiveStudents) as number;
  if (peak < counted) throw new Error(`the stated peak ${peak} is below the counted peak ${counted}`);
  const billableStudents = Math.max(0, peak - inv.freeStudents);
  const amountNpr = billableStudents * inv.pricePerStudentNpr;
  if (!Number.isSafeInteger(amountNpr)) throw new Error('the amount is out of range');
  const before = { peakActiveStudents: inv.peakActiveStudents, billableStudents: inv.billableStudents, amountNpr: inv.amountNpr, coverageComplete: inv.coverageComplete === true };
  await deps.ddb.send(new TransactWriteCommand({
    TransactItems: [
      statusUpdate(deps, inv, 'draft', actor, {
        peakActiveStudents: peak, billableStudents, amountNpr, coverageComplete: true,
        peakStatedBy: `owner:${actor}`, peakStatedReason: why, countedPeakActiveStudents: counted,
      }, false),
      auditItem(deps, tenantId, 'PLAN_INVOICE_AMENDED', actor, {
        invoiceSk, before, after: { peakActiveStudents: peak, billableStudents, amountNpr, coverageComplete: true },
        snapshotDays: inv.snapshotDays ?? null, periodDays: inv.periodDays ?? null, reason: why,
      }),
    ] as never,
  }));
  return { amountNpr, billableStudents };
}

/** Drafts waiting for review, or issued invoices by due date, through GSI1. */
export async function listInvoices(deps: BillingDeps, status: 'draft' | 'issued'): Promise<Record<string, any>[]> {
  const items: Record<string, any>[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const out = await deps.ddb.send(new QueryCommand({
      TableName: deps.table, IndexName: 'GSI1',
      KeyConditionExpression: 'gsi1pk = :pk',
      ExpressionAttributeValues: { ':pk': `PLAN_INVOICE#${status}` },
      ExclusiveStartKey: startKey,
    }));
    items.push(...((out.Items ?? []) as Record<string, any>[]));
    startKey = out.LastEvaluatedKey;
  } while (startKey);
  return items;
}
