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
 *                       `invoice.cancelled` / `invoice.written_off` audit row,
 *                       in one transaction (at most 100 items; an account with
 *                       more changes gets a chain of them). The ledger line
 *                       reads as the service's own reversal ("Invoice … cancelled"),
 *                       because parents see it on their statement.
 *                       Also INVOICE_IDENTITY on a posted dead invoice whose
 *                       reversal was undone (its reversal debits net to 0).
 *   reverse_zeroed      DOCUMENTS_VS_BALANCE on an account, explained exactly
 *                       by posted, unreversed dead invoices whose amountDue
 *                       was already 0: the balance still counts what they owed
 *                       at the cancel (grandTotal − amountPaid − amountCredited).
 *                       The same writes, with amountDue left at 0.
 *   zero_amount_due     INVOICE_IDENTITY on a dead invoice that never posted
 *                       (or was reversed in full: its adjustment / write-off
 *                       debits net to −(what it owed at the cancel)): amountDue 0. No ledger
 *                       entry and no balance change, because none was owed.
 *
 * Nothing is deleted or overwritten. Each touched invoice gets an entry in
 * its `remediations` list (task, kind, amount, previous amountDue, ledger
 * entry id). That list is what `--undo` reads.
 *
 * Before anything is written, the plan is applied to an in-memory copy and
 * reconciled again. Unless every targeted violation goes, no new one
 * appears, and every violation it does not handle keeps exactly its expected
 * and actual values, the run stops (exit 2) and writes nothing. A violation
 * the script does not handle is listed as `untouched`, for the owner.
 *
 * --undo writes the opposite compensating entry for each remediation not yet
 * undone: a positive `adjustment` debit, the balance raised by it, amountDue
 * back to its previous value, and an `invoice.issued` audit row (the action
 * that posts a receivable). Balances and amounts return exactly to where they
 * were. The reconciliation then names those invoices INVOICE_IDENTITY instead
 * of CANCELLED_STILL_OWED (a negative entry exists), and a later remediate
 * run plans them as reverse_receivable again.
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
 *   --invoice <n>   Invoice number or id; repeatable. Only these are changed
 *                   (or undone); the rest are listed as `untouched`. A value
 *                   that matches nothing to change stops the run, and so does
 *                   a number that more than one invoice carries.
 *   --school <id>   Which school the --invoice numbers belong to.
 *   --record <file> A new JSON file holding, per transaction, the values
 *                   before and after, the ledger lines and the outcome. It is
 *                   written before the first write (outcome `pending`) and
 *                   again at the end. Use it on the dry run and on --apply.
 *
 * Any other argument stops the run.
 *
 * Output: CSV on stdout, summary on stderr. It carries tenant, invoice and
 * account ids: tee it to ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys} and
 * never commit it. Exit 0 = done (or nothing to do), 2 = the plan does not
 * reach 0 or a write lost its condition, 1 = runtime failure.
 */

import { writeFileSync } from 'node:fs';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, TransactWriteCommand, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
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
import { buildAuditEntity, type LedgerAuditInput } from '../../server/application/microservices/finance/src/common/entities/finance-ledger-audit.builder';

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
  invoices?: string[];
  school?: string;
  record?: string;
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

const VALUE_FLAGS = new Set(['--table', '--region', '--tenant', '--actor', '--invoice', '--school', '--record']);
const SWITCHES = new Set(['--apply', '--undo']);

/** A mistyped `--invoice` would otherwise be skipped, leaving the run on every invoice. */
function assertKnown(argv: string[]): void {
  for (let i = 0; i < argv.length; i += 1) {
    if (VALUE_FLAGS.has(argv[i])) i += 1;
    else if (!SWITCHES.has(argv[i])) throw new Error(`Unknown argument: ${argv[i]}`);
  }
}

export function parseArgs(argv: string[]): Args {
  const { get, ...base } = parseTenantArgs(argv);
  const invoices = argv.flatMap((a, i) => {
    if (a !== '--invoice') return [];
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error('Missing value for --invoice');
    return [v];
  });
  assertKnown(argv);
  const record = get('--record');
  const school = get('--school');
  if (school && !invoices.length) throw new Error('--school only says which school an --invoice means');
  return {
    ...base, undo: argv.includes('--undo'), actor: get('--actor') ?? 'remediation-fin-9-1',
    ...(invoices.length ? { invoices } : {}), ...(school ? { school } : {}), ...(record ? { record } : {}),
  };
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

/** Net of the adjustment / write-off debits referencing each invoice (a reversal is negative; an undo adds it back). */
function ledgerFacts(ledger: LedgerRow[]) {
  const posted = new Set<string>();
  const reversalNet = new Map<string, number>();
  for (const e of ledger) {
    if (!e.referenceId) continue;
    if (e.entryType === 'invoice') posted.add(e.referenceId);
    if (e.entryType === 'adjustment' || e.entryType === 'write_off') {
      reversalNet.set(e.referenceId, round2((reversalNet.get(e.referenceId) ?? 0) + (e.debit ?? 0)));
    }
  }
  return { posted, reversalNet };
}

/** What a dead invoice still owed when it was cancelled. */
const owedAtCancel = (inv: InvoiceRow) => round2(Math.max(0, inv.grandTotal - inv.amountPaid - (inv.amountCredited ?? 0)));

const near = (a: number, b: number) => Math.abs(round2(a) - round2(b)) <= TOLERANCE;

export function planRemediation(rows: Rows, violations: Violation[] = reconcileRows(rows)): Plan {
  const invoiceById = new Map(rows.invoices.map((i) => [i.invoiceId, i]));
  const accountByKey = new Map(rows.accounts.map((a) => [key(a.schoolId, a.studentId), a]));
  const accountById = new Map(rows.accounts.map((a) => [a.accountId, a]));
  const { posted, reversalNet } = ledgerFacts(rows.ledger);
  const net = (inv: InvoiceRow) => reversalNet.get(inv.invoiceId) ?? 0;
  /** Reversed in full: its reversal debits net to −(what it owed at the cancel). */
  const reversed = (inv: InvoiceRow) => owedAtCancel(inv) > 0 && near(net(inv), -owedAtCancel(inv));
  /** Posted, and nothing (or only a reversal that was undone) has taken it off the balance. */
  const unreversed = (inv: InvoiceRow) => posted.has(inv.invoiceId) && near(net(inv), 0);
  const fixes: Fix[] = [];
  const untouched: Violation[] = [];
  const handled = new Set<string>();
  const reverse = (v: Violation, inv: InvoiceRow & Row) => {
    const account = accountByKey.get(key(inv.schoolId, inv.studentId));
    if (!account || !near(inv.amountDue, owedAtCancel(inv))) { untouched.push(v); return; }
    fixes.push({ kind: 'reverse_receivable', check: v.check, invoice: inv, account, amount: round2(inv.amountDue), previousAmountDue: inv.amountDue, newAmountDue: 0 });
    handled.add(inv.invoiceId);
  };

  for (const v of violations) {
    const inv = v.invoiceId ? invoiceById.get(v.invoiceId) : undefined;
    if (!inv || !DEAD.has(inv.status)) continue;
    if (v.check === 'CANCELLED_STILL_OWED') {
      reverse(v, inv);
    } else if (v.check === 'INVOICE_IDENTITY') {
      if (!posted.has(inv.invoiceId) || reversed(inv)) {
        fixes.push({ kind: 'zero_amount_due', check: v.check, invoice: inv, amount: 0, previousAmountDue: inv.amountDue, newAmountDue: expectedAmountDue(inv) });
        handled.add(inv.invoiceId);
      } else if (unreversed(inv) && inv.amountDue > TOLERANCE) {
        // A reversal that was undone: the receivable is back in the balance.
        reverse(v, inv);
      } else {
        untouched.push(v);
      }
    }
  }

  for (const v of violations) {
    if (v.check !== 'DOCUMENTS_VS_BALANCE') continue;
    const account = v.accountId ? accountById.get(v.accountId) : undefined;
    const gap = round2(v.actual - v.expected);
    const zeroed = account
      ? rows.invoices.filter((i) =>
          i.schoolId === account.schoolId && i.studentId === account.studentId && DEAD.has(i.status) &&
          unreversed(i) && !handled.has(i.invoiceId) && i.amountDue <= TOLERANCE && owedAtCancel(i) > 0)
      : [];
    const explained = round2(zeroed.reduce((s, i) => s + owedAtCancel(i), 0));
    if (!account || zeroed.length === 0 || !near(explained, gap)) { untouched.push(v); continue; }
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

const isNamed = (inv: InvoiceRow, names: string[], school?: string) =>
  (!school || inv.schoolId === school) && (names.includes(inv.invoiceId) || names.includes(inv.invoiceNumber ?? ''));

/** Invoice numbers are per school, and a run covers the whole tenant. */
function assertUnambiguous(names: string[], all: InvoiceRow[], school?: string): void {
  for (const name of names) {
    const matches = all.filter((i) => isNamed(i, [name], school));
    if (matches.length > 1) {
      const which = matches.map((i) => `${i.invoiceId} (school ${i.schoolId})`).join(', ');
      throw new Error(`--invoice ${name} matches ${matches.length} invoices: ${which}. Add --school or pass the invoice id`);
    }
  }
}

function assertAllFound(names: string[], found: InvoiceRow[], school?: string): void {
  const missing = names.filter((n) => !found.some((i) => isNamed(i, [n], school)));
  if (missing.length) throw new Error(`--invoice matches nothing to change: ${missing.join(', ')}`);
}

/** The plan cut down to the named invoices; the others' violations become `untouched`. */
export function selectFixes(plan: Plan, violations: Violation[], names: string[], school?: string): Plan {
  assertAllFound(names, plan.fixes.map((f) => f.invoice), school);
  const fixes = plan.fixes.filter((f) => isNamed(f.invoice, names, school));
  const targeted = new Set(fixes.map(targetOf));
  return { fixes, untouched: violations.filter((v) => !targeted.has(violationId(v))) };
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
  /** Untouched violations whose expected or actual value the plan would move. */
  changed: Violation[];
}

const valueOf = (v: Violation) => `${round2(v.expected)}|${round2(v.actual)}`;

/**
 * The plan must clear every violation it targets, create none, and leave
 * every violation it does not handle exactly as it was: same expected, same
 * actual. A plan that moves an untouched figure (an account's
 * DOCUMENTS_VS_BALANCE gap, say) is refused.
 */
export function verifyPlan(rows: Rows, plan: Plan): Verification {
  const before = reconcileRows(rows);
  const after = reconcileRows(simulate(rows, plan.fixes));
  const untouched = new Set(plan.untouched.map(violationId));
  const beforeIds = new Set(before.map(violationId));
  const values = (list: Violation[], id: string) => list.filter((v) => violationId(v) === id).map(valueOf).sort().join(';');
  const remaining = after.filter((v) => beforeIds.has(violationId(v)) && !untouched.has(violationId(v)));
  const introduced = after.filter((v) => !beforeIds.has(violationId(v)));
  const changed = plan.untouched.filter((v, i, all) =>
    all.findIndex((w) => violationId(w) === violationId(v)) === i && values(before, violationId(v)) !== values(after, violationId(v)));
  return { ok: remaining.length === 0 && introduced.length === 0 && changed.length === 0, remaining, introduced, changed };
}

interface Actor { userId: string }

function auditPut(table: string, inv: InvoiceRow & Row, actor: Actor, now: string, input: Omit<LedgerAuditInput, 'subjectType' | 'subjectId' | 'schoolId' | 'studentId'>): Tx[number] {
  return {
    Put: {
      TableName: table,
      ConditionExpression: 'attribute_not_exists(entityKey)',
      Item: buildAuditEntity(inv.tenantId, {
        ...input, subjectType: 'INVOICE', subjectId: inv.invoiceId, schoolId: inv.schoolId, studentId: inv.studentId,
      }, { userId: actor.userId }, now),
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

function accountUpdate(table: string, acc: AccountRow & Row, version: number, prevBalance: number, newBalance: number, now: string): Tx[number] {
  return {
    Update: {
      TableName: table,
      Key: { tenantId: acc.tenantId, entityKey: acc.entityKey as string },
      UpdateExpression: 'SET balance = :bal, updatedAt = :now, #v = #v + :one',
      ConditionExpression: '#v = :version AND balance = :prevBal',
      ExpressionAttributeNames: { '#v': 'version' },
      ExpressionAttributeValues: { ':bal': newBalance, ':now': now, ':one': 1, ':version': version, ':prevBal': prevBalance },
    },
  };
}

export interface Ctx { table: string; actor: Actor; now: string; date: string }

/** DynamoDB's TransactWriteItems limit. */
export const MAX_TRANSACTION_ITEMS = 100;
/** Each money change is a ledger Put, an invoice Update and an audit Put; the account Update is shared. */
const CHANGES_PER_TRANSACTION = Math.floor((MAX_TRANSACTION_ITEMS - 1) / 3);

interface MoneyChange<T> {
  source: T;
  invoice: InvoiceRow & Row;
  /** Signed: negative takes the amount off the balance. */
  debit: number;
  newAmountDue: number;
  description: string;
  note: Omit<Annotation, 'ledgerEntryId'>;
  audit: (entryId: string, before: number, after: number) => Omit<LedgerAuditInput, 'subjectType' | 'subjectId' | 'schoolId' | 'studentId'>;
}

/**
 * One account's changes, in transactions of at most 100 items: each holds
 * its changes' ledger entries, invoice updates and audit rows, and one
 * account update. A later transaction is conditional on the version and
 * balance the earlier one leaves, so the chain stops at the first lost race.
 */
function accountTransactions<T>(acc: AccountRow & Row, changes: MoneyChange<T>[], ctx: Ctx): { sources: T[]; items: Tx }[] {
  const out: { sources: T[]; items: Tx }[] = [];
  let balance = acc.balance;
  let version = acc.version as number;
  for (let i = 0; i < changes.length; i += CHANGES_PER_TRANSACTION) {
    const chunk = changes.slice(i, i + CHANGES_PER_TRANSACTION);
    const start = balance;
    const items: Tx = [];
    for (const c of chunk) {
      const before = balance;
      balance = round2(balance + c.debit);
      const entry = createLedgerEntryEntity(c.invoice.tenantId, {
        studentAccountId: acc.accountId, studentId: acc.studentId,
        entryType: c.debit < 0 && c.invoice.status === 'written_off' ? 'write_off' : 'adjustment',
        referenceId: c.invoice.invoiceId, description: c.description, debit: c.debit, credit: 0, balance, date: ctx.date,
      }, ctx.actor.userId, { at: ctx.now });
      items.push({ Put: { TableName: ctx.table, Item: entry, ConditionExpression: 'attribute_not_exists(entityKey)' } });
      items.push(invoiceUpdate(ctx.table, c.invoice, c.newAmountDue, { ...c.note, ledgerEntryId: entry.entryId }, ctx.now));
      items.push(auditPut(ctx.table, c.invoice, ctx.actor, ctx.now, c.audit(entry.entryId, before, balance)));
    }
    items.push(accountUpdate(ctx.table, acc, version, start, balance, ctx.now));
    version += 1;
    out.push({ sources: chunk.map((c) => c.source), items });
  }
  return out;
}

const labelOf = (inv: InvoiceRow) => `${inv.invoiceNumber ?? inv.invoiceId}`;

/**
 * Transactions for the plan: per account, the reversals (see
 * accountTransactions); a zero_amount_due fix is one invoice update alone.
 * The ledger line reads as the service's own cancel reversal does, because
 * parents see it on their statement.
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
    const changes: MoneyChange<Fix>[] = group.map((f) => {
      const writeOff = f.invoice.status === 'written_off';
      return {
        source: f,
        invoice: f.invoice,
        debit: -f.amount,
        newAmountDue: f.newAmountDue,
        description: `Invoice ${labelOf(f.invoice)} ${writeOff ? 'written off' : 'cancelled'}`,
        note: { task: TASK, kind: f.kind, amount: f.amount, previousAmountDue: f.previousAmountDue, at: ctx.now, by: ctx.actor.userId },
        audit: (entryId, before, after) => ({
          action: writeOff ? 'invoice.written_off' : 'invoice.cancelled',
          amount: f.amount,
          reason: `${TASK}: the reversal this ${writeOff ? 'write-off' : 'cancel'} did not post before #502`,
          refs: { invoiceNumber: labelOf(f.invoice), ledgerEntryIds: [entryId], remediation: TASK },
          before: { amountDue: f.previousAmountDue, balance: before },
          after: { amountDue: f.newAmountDue, balance: after, ledgerReversed: true },
        }),
      };
    });
    for (const tx of accountTransactions(group[0].account!, changes, ctx)) out.push({ fixes: tx.sources, items: tx.items });
  }
  return out;
}

export interface UndoFix {
  invoice: InvoiceRow & Row;
  account?: AccountRow & Row;
  note: Annotation;
}

/** Remediations by this script not yet undone. */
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

/**
 * The undo puts the receivable back: a positive adjustment debit, the
 * balance raised and amountDue restored. Its audit row is `invoice.issued`,
 * the action that posts an invoice's receivable to the ledger; `reason` and
 * `refs.undoes` say it reverses a remediation.
 */
export function buildUndoTransactions(undos: UndoFix[], ctx: Ctx): { undos: UndoFix[]; items: Tx }[] {
  const out: { undos: UndoFix[]; items: Tx }[] = [];
  const note = (u: UndoFix): Omit<Annotation, 'ledgerEntryId'> => ({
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
    const changes: MoneyChange<UndoFix>[] = group.map((u) => ({
      source: u,
      invoice: u.invoice,
      debit: u.note.amount,
      newAmountDue: u.note.previousAmountDue,
      description: `Invoice ${labelOf(u.invoice)}: charge restored`,
      note: note(u),
      audit: (entryId, before, after) => ({
        action: 'invoice.issued',
        amount: u.note.amount,
        reason: `${UNDO_TASK}: the ${TASK} reversal is undone and the receivable posted again`,
        refs: { invoiceNumber: labelOf(u.invoice), ledgerEntryIds: [entryId], undoes: u.note.ledgerEntryId ?? '', remediation: UNDO_TASK },
        before: { amountDue: u.invoice.amountDue, balance: before },
        after: { amountDue: u.note.previousAmountDue, balance: after, ledgerReversed: false },
      }),
    }));
    for (const tx of accountTransactions(group[0].account!, changes, ctx)) out.push({ undos: tx.sources, items: tx.items });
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

export interface TxRecord {
  outcome: Outcome | 'pending';
  invoices: { invoiceId: string; invoiceNumber?: string; status: string; amountDueBefore: number; amountDueAfter: number; versionBefore: unknown }[];
  account?: { accountId: string; balanceBefore: number; balanceAfter: number; versionBefore: number; totalPaid: unknown };
  ledgerEntries: Row[];
}

function txRecord(invoices: (InvoiceRow & Row)[], account: (AccountRow & Row) | undefined, items: Tx): TxRecord {
  const updates = items.flatMap((i) => (i.Update ? [i.Update] : []));
  const bal = updates.map((u) => u.ExpressionAttributeValues!).find((v) => ':bal' in v);
  return {
    outcome: 'pending',
    invoices: invoices.map((inv) => ({
      invoiceId: inv.invoiceId,
      invoiceNumber: inv.invoiceNumber,
      status: inv.status,
      amountDueBefore: inv.amountDue,
      amountDueAfter: updates.find((u) => u.Key!.entityKey === inv.entityKey)!.ExpressionAttributeValues![':due'] as number,
      versionBefore: inv.version,
    })),
    ...(bal && account
      ? { account: { accountId: account.accountId, balanceBefore: bal[':prevBal'] as number, balanceAfter: bal[':bal'] as number, versionBefore: bal[':version'] as number, totalPaid: account.totalPaid } }
      : {}),
    ledgerEntries: items.flatMap((i) => {
      const item = i.Put?.Item as Row | undefined;
      if (item?.entityType !== 'LEDGER_ENTRY') return [];
      const { entryId, entryType, referenceId, description, debit, credit, balance, date } = item;
      return [{ entryId, entryType, referenceId, description, debit, credit, balance, date }];
    }),
  };
}

/** Holds no names: ids, invoice numbers and figures only. */
function recordWriter(args: Args, at: string, untouched: Violation[], transactions: TxRecord[]) {
  let flag = 'wx';
  return () => {
    if (!args.record) return;
    writeFileSync(args.record, JSON.stringify({
      task: args.undo ? UNDO_TASK : TASK, table: args.table, tenant: args.tenant, at, apply: args.apply,
      howToUndo: args.undo ? 'run without --undo to remediate again' : 'run with --undo (add --apply to write); it restores amountDue and balance with compensating ledger entries',
      transactions,
      untouched: untouched.map((v) => ({ check: v.check, invoiceId: v.invoiceId, accountId: v.accountId, expected: v.expected, actual: v.actual })),
    }, null, 2), { flag, mode: 0o600 });
    flag = 'w';
  };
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
  if (args.invoices) assertUnambiguous(args.invoices, rows.invoices, args.school);
  out(CSV_HEADER);

  if (args.undo) {
    let undos = planUndo(rows);
    if (args.invoices) {
      assertAllFound(args.invoices, undos.map((u) => u.invoice), args.school);
      undos = undos.filter((u) => isNamed(u.invoice, args.invoices!, args.school));
    }
    const txs = buildUndoTransactions(undos, ctx);
    const records = txs.map((t) => txRecord(t.undos.map((u) => u.invoice), t.undos[0].account, t.items));
    const save = recordWriter(args, now, [], records);
    save();
    try {
      for (const [i, tx] of txs.entries()) {
        const outcome = args.apply ? await write(doc, tx.items) : 'would_write';
        records[i].outcome = outcome;
        for (const u of tx.undos) {
          counts[outcome] += 1;
          out(csv(['undo', u.note.kind, '', u.invoice.tenantId, u.invoice.invoiceId, u.invoice.invoiceNumber, u.invoice.status,
            u.account?.accountId, u.note.amount, u.invoice.amountDue, u.note.previousAmountDue, outcome]));
        }
      }
    } finally {
      save();
    }
    return { counts, exitCode: counts.skipped_changed > 0 ? 2 : 0 };
  }

  const violations = reconcileRows(rows);
  const full = planRemediation(rows, violations);
  const plan = args.invoices ? selectFixes(full, violations, args.invoices, args.school) : full;
  const verification = verifyPlan(rows, plan);
  for (const v of plan.untouched) {
    counts.untouched += 1;
    out(csv(['remediate', '', v.check, v.tenantId, v.invoiceId, '', '', v.accountId, round2(v.actual - v.expected), '', '', 'untouched']));
  }
  const refused = !verification.ok;
  const txs = buildTransactions(plan.fixes, ctx);
  const records = txs.map((t) => txRecord(t.fixes.map((f) => f.invoice), t.fixes[0].account, t.items));
  const save = recordWriter(args, now, plan.untouched, records);
  save();
  try {
    for (const [i, tx] of txs.entries()) {
      const outcome: Outcome = refused ? 'plan_refused' : args.apply ? await write(doc, tx.items) : 'would_write';
      records[i].outcome = outcome;
      for (const f of tx.fixes) {
        counts[outcome] += 1;
        out(csv(['remediate', f.kind, f.check, f.invoice.tenantId, f.invoice.invoiceId, f.invoice.invoiceNumber, f.invoice.status,
          f.account?.accountId, f.amount, f.previousAmountDue, f.newAmountDue, outcome]));
      }
    }
  } finally {
    save();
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
      `[remediate-cancelled] REFUSED: after the plan ${verification.remaining.length} targeted violation(s) remain, ` +
        `${verification.introduced.length} would be introduced and ${verification.changed.length} untouched one(s) would move; ` +
        'nothing was written\n',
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
