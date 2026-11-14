/// <reference types="node" />
/**
 * FIN-9.1 — remediate cancelled and written-off invoices that the
 * reconciliation reports (the pre-#502 baseline; pilot rows are #507).
 *
 * Before the cancel-reversal fix of 2026-09-24 (#502), cancel neither zeroed
 * `amountDue` nor reversed the receivable. Three shapes remain, and this
 * script touches only an invoice or account the reconciliation names:
 *
 *   reverse_receivable  CANCELLED_STILL_OWED: posted, never reversed, still
 *                       owed. Writes what cancel writes today: an
 *                       `adjustment` (write-off: `write_off`) ledger entry
 *                       with a NEGATIVE debit of the amount, the account
 *                       balance lowered by it, amountDue 0, and an
 *                       `invoice.cancelled` / `invoice.written_off` audit row.
 *                       Same transaction.
 *   reverse_zeroed      DOCUMENTS_VS_BALANCE on an account, explained exactly
 *                       by posted, unreversed dead invoices whose amountDue
 *                       was already 0: the balance still counts what they owed
 *                       at the cancel (grandTotal − amountPaid − amountCredited).
 *                       The same writes, with amountDue left at 0.
 *   zero_amount_due     INVOICE_IDENTITY on a dead invoice that never posted
 *                       (or was already reversed): amountDue 0. No ledger
 *                       entry and no balance change, because none was owed.
 *
 * Nothing is deleted or overwritten. Each touched invoice gets an entry in
 * its `remediations` list (task, kind, amount, previous amountDue, ledger
 * entry id). That list is what `--undo` reads.
 *
 * Before anything is written, the plan is applied to an in-memory copy and
 * reconciled again. Unless every targeted violation goes and no new one
 * appears, the run stops (exit 2) and writes nothing. A violation the
 * script does not handle is listed as `untouched`, for the owner.
 *
 * --undo writes the opposite compensating entry for each remediation not yet
 * undone: a positive `adjustment` debit, the balance raised by it, amountDue
 * back to its previous value, and an audit row. Balances and amounts return
 * exactly to where they were. The reconciliation then names those invoices
 * INVOICE_IDENTITY instead of CANCELLED_STILL_OWED, because a reversal entry
 * now exists. The money is the same.
 *
 * Usage (dry run, the default, writes nothing):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/finance-remediate-cancelled-invoices.ts \
 *     --table edforge-finance-basic --region ap-south-1 --tenant <tenantId>
 *
 * Flags:
 *   --tenant <id>   Required. One tenant's partition, read with Query only.
 *                   There is no all-tenants mode.
 *   --apply         Write the plan. OWNER ACTION, after the school confirmed
 *                   the cancellations were intended (#507).
 *   --undo          Reverse this script's earlier remediations (with --apply
 *                   to write; without, lists what it would undo).
 *   --actor <id>    The operator id stamped on audit rows (default
 *                   `remediation-fin-9-1`).
 *
 * Output: CSV on stdout, summary on stderr. It carries tenant, invoice and
 * account ids: tee it to ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys} and
 * never commit it. Exit 0 = done (or nothing to do), 2 = the plan does not
 * reach 0 or a write lost its condition, 1 = runtime failure.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, TransactWriteCommand, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { v4 as uuid } from 'uuid';
import {
  expectedAmountDue,
  reconcile,
  round2,
  type AccountRow,
  type Check,
  type CreditNoteRow,
  type InvoiceRow,
  type LedgerRow,
  type PaymentRow,
  type Violation,
} from '../../server/lib/finance-reconciliation/reconcile';
import { loadTenantRows } from '../../server/lib/finance-reconciliation/lambda/handler';
import { createLedgerEntryEntity } from '../../server/application/microservices/finance/src/common/entities/ledger-entry.entity';
import { GSIKeyBuilder } from '../../server/application/microservices/finance/src/common/entities/base.entity';

export const TASK = 'FIN-9.1';
export const UNDO_TASK = 'FIN-9.1-undo';
const DEAD = new Set(['cancelled', 'written_off']);
const TOLERANCE = 0.005;

type Tx = NonNullable<TransactWriteCommandInput['TransactItems']>;
type Row = Record<string, unknown>;

export interface Args {
  table: string;
  region: string;
  tenant: string;
  apply: boolean;
  undo: boolean;
  actor: string;
}

/** Shared by the Sprint 9 data scripts: one tenant, Query only, dry run unless --apply. */
export function parseTenantArgs(argv: string[]): Omit<Args, 'undo' | 'actor'> & { get: (flag: string) => string | undefined } {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  if (argv.includes('--all-tenants')) throw new Error('There is no --all-tenants: pass --tenant <id>');
  const table = get('--table');
  const region = get('--region');
  const tenant = get('--tenant');
  if (!table) throw new Error('Missing required arg: --table');
  if (!region) throw new Error('Missing required arg: --region');
  if (!tenant) throw new Error('Missing required arg: --tenant');
  return { table, region, tenant, apply: argv.includes('--apply'), get };
}

export function parseArgs(argv: string[]): Args {
  const { get, ...base } = parseTenantArgs(argv);
  return { ...base, undo: argv.includes('--undo'), actor: get('--actor') ?? 'remediation-fin-9-1' };
}

export interface Rows {
  accounts: (AccountRow & Row)[];
  invoices: (InvoiceRow & Row)[];
  ledger: (LedgerRow & Row)[];
  creditNotes: CreditNoteRow[];
  payments: PaymentRow[];
}

export async function loadRows(doc: Pick<DynamoDBDocumentClient, 'send'>, table: string, tenant: string): Promise<Rows> {
  const loaded = await loadTenantRows(doc, table, tenant, { maxItems: Number.MAX_SAFE_INTEGER, deadline: Number.MAX_SAFE_INTEGER });
  return {
    accounts: loaded.rows.BILLING_ACCOUNT as Rows['accounts'],
    invoices: loaded.rows.INVOICE as Rows['invoices'],
    ledger: loaded.rows.LEDGER_ENTRY as Rows['ledger'],
    creditNotes: loaded.rows.CREDIT_NOTE as unknown as CreditNoteRow[],
    payments: loaded.rows.PAYMENT as unknown as PaymentRow[],
  };
}

export const reconcileRows = (r: Rows): Violation[] => reconcile(r.accounts, r.invoices, r.ledger, r.creditNotes, r.payments);

export type Kind = 'reverse_receivable' | 'reverse_zeroed' | 'zero_amount_due';

export interface Fix {
  kind: Kind;
  check: Check;
  invoice: InvoiceRow & Row;
  /** The account whose balance moves; absent for zero_amount_due. */
  account?: AccountRow & Row;
  /** What the balance stops counting (0 for zero_amount_due). */
  amount: number;
  previousAmountDue: number;
  newAmountDue: number;
}

export interface Plan {
  fixes: Fix[];
  /** Violations this script does not handle: listed for the owner. */
  untouched: Violation[];
}

const key = (schoolId: string, studentId: string) => `${schoolId}#${studentId}`;

const violationId = (v: Pick<Violation, 'check' | 'invoiceId' | 'accountId'>) => `${v.check}|${v.invoiceId ?? ''}|${v.accountId ?? ''}`;

/** The violation a fix clears: DOCUMENTS_VS_BALANCE is reported on the account, the others on the invoice. */
const targetOf = (f: Fix) =>
  f.check === 'DOCUMENTS_VS_BALANCE' ? violationId({ check: f.check, accountId: f.account!.accountId }) : violationId({ check: f.check, invoiceId: f.invoice.invoiceId });

function ledgerFacts(ledger: LedgerRow[]) {
  const posted = new Set<string>();
  const reversed = new Set<string>();
  for (const e of ledger) {
    if (!e.referenceId) continue;
    if (e.entryType === 'invoice') posted.add(e.referenceId);
    if ((e.entryType === 'adjustment' || e.entryType === 'write_off') && (e.debit ?? 0) < 0) reversed.add(e.referenceId);
  }
  return { posted, reversed };
}

/** What a dead invoice still owed when it was cancelled. */
const owedAtCancel = (inv: InvoiceRow) => round2(Math.max(0, inv.grandTotal - inv.amountPaid - (inv.amountCredited ?? 0)));

export function planRemediation(rows: Rows, violations: Violation[] = reconcileRows(rows)): Plan {
  const invoiceById = new Map(rows.invoices.map((i) => [i.invoiceId, i]));
  const accountByKey = new Map(rows.accounts.map((a) => [key(a.schoolId, a.studentId), a]));
  const accountById = new Map(rows.accounts.map((a) => [a.accountId, a]));
  const { posted, reversed } = ledgerFacts(rows.ledger);
  const fixes: Fix[] = [];
  const untouched: Violation[] = [];
  const handled = new Set<string>();

  for (const v of violations) {
    const inv = v.invoiceId ? invoiceById.get(v.invoiceId) : undefined;
    if (v.check === 'CANCELLED_STILL_OWED' && inv) {
      const account = accountByKey.get(key(inv.schoolId, inv.studentId));
      if (!account) { untouched.push(v); continue; }
      fixes.push({ kind: 'reverse_receivable', check: v.check, invoice: inv, account, amount: round2(inv.amountDue), previousAmountDue: inv.amountDue, newAmountDue: 0 });
      handled.add(inv.invoiceId);
    } else if (v.check === 'INVOICE_IDENTITY' && inv && DEAD.has(inv.status) && (!posted.has(inv.invoiceId) || reversed.has(inv.invoiceId))) {
      fixes.push({ kind: 'zero_amount_due', check: v.check, invoice: inv, amount: 0, previousAmountDue: inv.amountDue, newAmountDue: expectedAmountDue(inv) });
      handled.add(inv.invoiceId);
    }
  }

  for (const v of violations) {
    if (v.check !== 'DOCUMENTS_VS_BALANCE') continue;
    const account = v.accountId ? accountById.get(v.accountId) : undefined;
    const gap = round2(v.actual - v.expected);
    const zeroed = account
      ? rows.invoices.filter((i) =>
          i.schoolId === account.schoolId && i.studentId === account.studentId && DEAD.has(i.status) &&
          posted.has(i.invoiceId) && !reversed.has(i.invoiceId) && !handled.has(i.invoiceId) &&
          i.amountDue <= TOLERANCE && owedAtCancel(i) > 0)
      : [];
    const explained = round2(zeroed.reduce((s, i) => s + owedAtCancel(i), 0));
    if (!account || zeroed.length === 0 || Math.abs(explained - gap) > TOLERANCE) { untouched.push(v); continue; }
    for (const inv of zeroed) {
      fixes.push({ kind: 'reverse_zeroed', check: v.check, invoice: inv, account, amount: owedAtCancel(inv), previousAmountDue: inv.amountDue, newAmountDue: inv.amountDue });
      handled.add(inv.invoiceId);
    }
  }

  const targeted = new Set(fixes.map(targetOf));
  for (const v of violations) {
    if (!targeted.has(violationId(v)) && !untouched.includes(v)) untouched.push(v);
  }
  return { fixes, untouched };
}

/** The plan applied to a copy of the rows, as the writes would leave them. */
export function simulate(rows: Rows, fixes: Fix[]): Rows {
  const accounts = rows.accounts.map((a) => ({ ...a }));
  const invoices = rows.invoices.map((i) => ({ ...i }));
  const ledger = [...rows.ledger];
  for (const f of fixes) {
    const inv = invoices.find((i) => i.invoiceId === f.invoice.invoiceId)!;
    inv.amountDue = f.newAmountDue;
    if (!f.account) continue;
    const acc = accounts.find((a) => a.accountId === f.account!.accountId)!;
    acc.balance = round2(acc.balance - f.amount);
    ledger.push({
      tenantId: inv.tenantId, studentAccountId: acc.accountId, referenceId: inv.invoiceId,
      entryType: inv.status === 'written_off' ? 'write_off' : 'adjustment', debit: -f.amount, credit: 0,
    });
  }
  return { ...rows, accounts, invoices, ledger };
}

export interface Verification {
  ok: boolean;
  /** Targeted violations still present after the plan. */
  remaining: Violation[];
  /** Violations the plan would create. */
  introduced: Violation[];
}

export function verifyPlan(rows: Rows, plan: Plan): Verification {
  const before = reconcileRows(rows);
  const after = reconcileRows(simulate(rows, plan.fixes));
  const untouched = new Set(plan.untouched.map(violationId));
  const beforeIds = new Set(before.map(violationId));
  const remaining = after.filter((v) => beforeIds.has(violationId(v)) && !untouched.has(violationId(v)));
  const introduced = after.filter((v) => !beforeIds.has(violationId(v)));
  return { ok: remaining.length === 0 && introduced.length === 0, remaining, introduced };
}

interface Actor { userId: string }

function auditPut(table: string, inv: InvoiceRow & Row, actor: Actor, now: string, input: {
  action: 'invoice.cancelled' | 'invoice.written_off'; amount: number; reason: string;
  refs: Record<string, string>; before: Row; after: Row;
}): Tx[number] {
  const auditId = uuid();
  return {
    Put: {
      TableName: table,
      ConditionExpression: 'attribute_not_exists(entityKey)',
      Item: {
        tenantId: inv.tenantId,
        entityKey: `AUDIT#FIN#INVOICE#${inv.invoiceId}#${now}#${auditId}`,
        entityType: 'FINANCE_AUDIT',
        auditId,
        action: input.action,
        subjectType: 'INVOICE',
        subjectId: inv.invoiceId,
        schoolId: inv.schoolId,
        studentId: inv.studentId,
        actorId: actor.userId,
        reason: input.reason,
        amount: input.amount,
        refs: input.refs,
        before: input.before,
        after: input.after,
        occurredAt: now,
        gsi1pk: GSIKeyBuilder.schoolScope(inv.tenantId, inv.schoolId),
        gsi1sk: `FINANCE_AUDIT#${now}`,
        gsi2pk: GSIKeyBuilder.studentScope(inv.tenantId, inv.studentId),
        gsi2sk: `FINANCE_AUDIT#${now}`,
        createdAt: now, createdBy: actor.userId, updatedAt: now, updatedBy: actor.userId, version: 1,
      },
    },
  };
}

interface Annotation { task: string; kind: Kind | 'undo'; amount: number; previousAmountDue: number; ledgerEntryId?: string; at: string; by: string; undoes?: string }

function invoiceUpdate(table: string, inv: InvoiceRow & Row, newAmountDue: number, note: Annotation, now: string): Tx[number] {
  return {
    Update: {
      TableName: table,
      Key: { tenantId: inv.tenantId, entityKey: inv.entityKey as string },
      UpdateExpression: 'SET amountDue = :due, remediations = list_append(if_not_exists(remediations, :none), :note), updatedAt = :now, #v = #v + :one',
      ConditionExpression: '#v = :version AND #status = :status AND amountDue = :prevDue',
      ExpressionAttributeNames: { '#v': 'version', '#status': 'status' },
      ExpressionAttributeValues: {
        ':due': newAmountDue, ':none': [], ':note': [note], ':now': now, ':one': 1,
        ':version': inv.version, ':status': inv.status, ':prevDue': inv.amountDue,
      },
    },
  };
}

function accountUpdate(table: string, acc: AccountRow & Row, newBalance: number, now: string): Tx[number] {
  return {
    Update: {
      TableName: table,
      Key: { tenantId: acc.tenantId, entityKey: acc.entityKey as string },
      UpdateExpression: 'SET balance = :bal, updatedAt = :now, #v = #v + :one',
      ConditionExpression: '#v = :version AND balance = :prevBal',
      ExpressionAttributeNames: { '#v': 'version' },
      ExpressionAttributeValues: { ':bal': newBalance, ':now': now, ':one': 1, ':version': acc.version, ':prevBal': acc.balance },
    },
  };
}

export interface Ctx { table: string; actor: Actor; now: string; date: string }

/**
 * One transaction per account (DynamoDB refuses two writes to one item in a
 * transaction): each invoice's ledger entry, invoice update and audit row, and
 * one account update with the summed change. zero_amount_due fixes go alone.
 */
export function buildTransactions(fixes: Fix[], ctx: Ctx): { fixes: Fix[]; items: Tx }[] {
  const out: { fixes: Fix[]; items: Tx }[] = [];
  const byAccount = new Map<string, Fix[]>();
  for (const f of fixes) {
    if (!f.account) {
      const note: Annotation = { task: TASK, kind: f.kind, amount: 0, previousAmountDue: f.previousAmountDue, at: ctx.now, by: ctx.actor.userId };
      out.push({ fixes: [f], items: [invoiceUpdate(ctx.table, f.invoice, f.newAmountDue, note, ctx.now)] });
      continue;
    }
    byAccount.set(f.account.accountId, [...(byAccount.get(f.account.accountId) ?? []), f]);
  }
  for (const group of byAccount.values()) {
    const acc = group[0].account!;
    let balance = acc.balance;
    const items: Tx = [];
    for (const f of group) {
      balance = round2(balance - f.amount);
      const writeOff = f.invoice.status === 'written_off';
      const label = `${f.invoice.invoiceNumber ?? f.invoice.invoiceId}`;
      const entry = createLedgerEntryEntity(f.invoice.tenantId, {
        studentAccountId: acc.accountId, studentId: acc.studentId,
        entryType: writeOff ? 'write_off' : 'adjustment', referenceId: f.invoice.invoiceId,
        description: `Invoice ${label} ${writeOff ? 'written off' : 'cancelled'}: reversal posted by ${TASK} (cancelled before #502)`,
        debit: -f.amount, credit: 0, balance, date: ctx.date,
      }, ctx.actor.userId, { at: ctx.now });
      items.push({ Put: { TableName: ctx.table, Item: entry, ConditionExpression: 'attribute_not_exists(entityKey)' } });
      const note: Annotation = { task: TASK, kind: f.kind, amount: f.amount, previousAmountDue: f.previousAmountDue, ledgerEntryId: entry.entryId, at: ctx.now, by: ctx.actor.userId };
      items.push(invoiceUpdate(ctx.table, f.invoice, f.newAmountDue, note, ctx.now));
      items.push(auditPut(ctx.table, f.invoice, ctx.actor, ctx.now, {
        action: writeOff ? 'invoice.written_off' : 'invoice.cancelled', amount: f.amount,
        reason: `${TASK}: the reversal this ${writeOff ? 'write-off' : 'cancel'} did not post before #502`,
        refs: { invoiceNumber: label, ledgerEntryId: entry.entryId, remediation: TASK },
        before: { amountDue: f.previousAmountDue, balance: round2(balance + f.amount) },
        after: { amountDue: f.newAmountDue, balance, ledgerReversed: true },
      }));
    }
    items.push(accountUpdate(ctx.table, acc, balance, ctx.now));
    out.push({ fixes: group, items });
  }
  return out;
}

export interface UndoFix {
  invoice: InvoiceRow & Row;
  account?: AccountRow & Row;
  note: Annotation;
}

/** Remediations by this script not yet undone, newest per invoice. */
export function planUndo(rows: Rows): UndoFix[] {
  const accountByKey = new Map(rows.accounts.map((a) => [key(a.schoolId, a.studentId), a]));
  const out: UndoFix[] = [];
  for (const inv of rows.invoices) {
    const notes = (inv.remediations as Annotation[] | undefined) ?? [];
    const undone = new Set(notes.filter((n) => n.task === UNDO_TASK).map((n) => n.undoes));
    const open = notes.filter((n) => n.task === TASK && !undone.has(n.at));
    for (const note of open) {
      out.push({ invoice: inv, account: note.amount > 0 ? accountByKey.get(key(inv.schoolId, inv.studentId)) : undefined, note });
    }
  }
  return out;
}

export function buildUndoTransactions(undos: UndoFix[], ctx: Ctx): { undos: UndoFix[]; items: Tx }[] {
  const out: { undos: UndoFix[]; items: Tx }[] = [];
  const note = (u: UndoFix): Annotation => ({
    task: UNDO_TASK, kind: 'undo', amount: u.note.amount, previousAmountDue: u.invoice.amountDue, at: ctx.now, by: ctx.actor.userId, undoes: u.note.at,
  });
  const byAccount = new Map<string, UndoFix[]>();
  for (const u of undos) {
    if (!u.account || u.note.amount === 0) {
      out.push({ undos: [u], items: [invoiceUpdate(ctx.table, u.invoice, u.note.previousAmountDue, note(u), ctx.now)] });
      continue;
    }
    byAccount.set(u.account.accountId, [...(byAccount.get(u.account.accountId) ?? []), u]);
  }
  for (const group of byAccount.values()) {
    const acc = group[0].account!;
    let balance = acc.balance;
    const items: Tx = [];
    for (const u of group) {
      const before = balance;
      balance = round2(balance + u.note.amount);
      const writeOff = u.invoice.status === 'written_off';
      const label = `${u.invoice.invoiceNumber ?? u.invoice.invoiceId}`;
      const entry = createLedgerEntryEntity(u.invoice.tenantId, {
        studentAccountId: acc.accountId, studentId: acc.studentId,
        entryType: 'adjustment', referenceId: u.invoice.invoiceId,
        description: `Invoice ${label}: ${TASK} reversal undone`,
        debit: u.note.amount, credit: 0, balance, date: ctx.date,
      }, ctx.actor.userId, { at: ctx.now });
      items.push({ Put: { TableName: ctx.table, Item: entry, ConditionExpression: 'attribute_not_exists(entityKey)' } });
      items.push(invoiceUpdate(ctx.table, u.invoice, u.note.previousAmountDue, { ...note(u), ledgerEntryId: entry.entryId }, ctx.now));
      items.push(auditPut(ctx.table, u.invoice, ctx.actor, ctx.now, {
        action: writeOff ? 'invoice.written_off' : 'invoice.cancelled', amount: u.note.amount,
        reason: `${UNDO_TASK}: the ${TASK} reversal is undone`,
        refs: { invoiceNumber: label, ledgerEntryId: entry.entryId, undoes: u.note.ledgerEntryId ?? '', remediation: UNDO_TASK },
        before: { amountDue: u.invoice.amountDue, balance: before },
        after: { amountDue: u.note.previousAmountDue, balance, ledgerReversed: false },
      }));
    }
    items.push(accountUpdate(ctx.table, acc, balance, ctx.now));
    out.push({ undos: group, items });
  }
  return out;
}

export type Outcome = 'would_write' | 'written' | 'skipped_changed' | 'untouched' | 'plan_refused';

export const CSV_HEADER = 'mode,kind,check,tenantId,invoiceId,invoiceNumber,status,accountId,amount,amountDueBefore,amountDueAfter,outcome';

const csv = (cells: (string | number | undefined)[]) =>
  cells.map((c) => {
    const s = c === undefined ? '' : String(c);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(',');

async function write(doc: Pick<DynamoDBDocumentClient, 'send'>, items: Tx): Promise<'written' | 'skipped_changed'> {
  try {
    await doc.send(new TransactWriteCommand({ TransactItems: items }));
    return 'written';
  } catch (e) {
    if ((e as Error).name === 'TransactionCanceledException') return 'skipped_changed';
    throw e;
  }
}

export interface RunResult {
  counts: Record<Outcome, number>;
  verification?: Verification;
  exitCode: 0 | 2;
}

export async function run(
  doc: Pick<DynamoDBDocumentClient, 'send'>,
  args: Args,
  out: (line: string) => void,
  clock: () => Date = () => new Date(),
): Promise<RunResult> {
  const rows = await loadRows(doc, args.table, args.tenant);
  const counts: Record<Outcome, number> = { would_write: 0, written: 0, skipped_changed: 0, untouched: 0, plan_refused: 0 };
  const now = clock().toISOString();
  const ctx: Ctx = { table: args.table, actor: { userId: args.actor }, now, date: now.slice(0, 10) };
  out(CSV_HEADER);

  if (args.undo) {
    for (const tx of buildUndoTransactions(planUndo(rows), ctx)) {
      const outcome = args.apply ? await write(doc, tx.items) : 'would_write';
      for (const u of tx.undos) {
        counts[outcome] += 1;
        out(csv(['undo', u.note.kind, '', u.invoice.tenantId, u.invoice.invoiceId, u.invoice.invoiceNumber, u.invoice.status,
          u.account?.accountId, u.note.amount, u.invoice.amountDue, u.note.previousAmountDue, outcome]));
      }
    }
    return { counts, exitCode: counts.skipped_changed > 0 ? 2 : 0 };
  }

  const plan = planRemediation(rows);
  const verification = verifyPlan(rows, plan);
  for (const v of plan.untouched) {
    counts.untouched += 1;
    out(csv(['remediate', '', v.check, v.tenantId, v.invoiceId, '', '', v.accountId, round2(v.actual - v.expected), '', '', 'untouched']));
  }
  const refused = !verification.ok;
  for (const tx of buildTransactions(plan.fixes, ctx)) {
    const outcome: Outcome = refused ? 'plan_refused' : args.apply ? await write(doc, tx.items) : 'would_write';
    for (const f of tx.fixes) {
      counts[outcome] += 1;
      out(csv(['remediate', f.kind, f.check, f.invoice.tenantId, f.invoice.invoiceId, f.invoice.invoiceNumber, f.invoice.status,
        f.account?.accountId, f.amount, f.previousAmountDue, f.newAmountDue, outcome]));
    }
  }
  return { counts, verification, exitCode: refused || counts.skipped_changed > 0 ? 2 : 0 };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }), { marshallOptions: { removeUndefinedValues: true } });
  process.stderr.write(
    `[remediate-cancelled] table=${args.table} region=${args.region} scope=tenant ` +
      `mode=${args.undo ? 'UNDO ' : ''}${args.apply ? 'APPLY' : 'dry-run'}\n`,
  );
  const { counts, verification, exitCode } = await run(doc, args, (line) => console.log(line));
  process.stderr.write(
    `[remediate-cancelled] ${Object.entries(counts).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`).join(' ') || 'nothing to do'}\n`,
  );
  if (verification && !verification.ok) {
    process.stderr.write(
      `[remediate-cancelled] REFUSED: after the plan ${verification.remaining.length} targeted violation(s) remain and ` +
        `${verification.introduced.length} would be introduced; nothing was written\n`,
    );
  }
  process.exit(exitCode);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[remediate-cancelled] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
