/// <reference types="node" />
/**
 * FIN-9.7 — record the owner's disposition for each cross-school account
 * (ACCOUNT_SCHOOL_MISMATCH, F-19) and each payment with an invalid paidAt
 * (PAID_AT_INVALID, F-06; the audit round's rows are F-20).
 *
 * These rows are not wrong money. A student billed at two schools, or a voided
 * payment that kept "not-a-date" as its paidAt, needs a decision, not an
 * arithmetic fix. Merging accounts would move money between schools and is
 * not done here. Rewriting paidAt would also move the payment's two index
 * sort keys that embed it, so it is not done either. The script annotates:
 * it appends `{ check, decision, note, at, by, task }` to the row's
 * `dispositions` list. The reconciliation (`reconcile()`, FIN-9.2) treats an
 * annotated row as explained for that check, so the check reads 0 once every
 * row has one.
 *
 * Without --dispositions, it lists the rows that still need one
 * (`needs_disposition`), which is the owner's worksheet. With a file
 * ([{ check, accountId | paymentId, decision, note }]), every entry must name
 * a row the check reports today and use a known decision. Any bad entry
 * refuses the whole file and writes nothing.
 *
 * A disposition is keyed by row and check: it explains that one account (or
 * payment) for that one check, and nothing else. A second account of the
 * same student needs its own entry. A row that later fails a different check
 * is reported for it. If the row's facts change after the decision (the
 * student is billed at the school again, a payment's date is corrected),
 * the disposition still stands: remove it by hand, or re-decide, and record
 * why.
 *
 * Decisions:
 *   ACCOUNT_SCHOOL_MISMATCH  transfer | billed_in_error | test_data | keep_both
 *   PAID_AT_INVALID          test_data | voided_keep
 * A row that needs a correction gets no disposition: it stays reported.
 *
 * Usage (dry run, the default, writes nothing):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/finance-record-dispositions.ts \
 *     --table edforge-finance-basic --region ap-south-1 --tenant <tenantId> \
 *     [--dispositions <file.json>] [--student-schools <academics.json>] [--apply] [--actor <id>]
 *
 * `--tenant` is required, there is no all-tenants mode, and reads are Query
 * only. `--apply` is an OWNER action. Each write is conditional on the row's
 * version, so a row that changed since the read is skipped. The disposition
 * file and the CSV carry ids and notes: keep them in
 * ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys} and never commit them.
 * Exit 0 = nothing left to decide, 2 = rows still need a disposition (or a
 * write was skipped, or the file was refused), 1 = runtime failure.
 */

import * as fs from 'fs';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { parseStudentSchools, reconcile, type StudentPlacement, type Violation } from '../../server/lib/finance-reconciliation/reconcile';
import { loadRows, parseTenantArgs, type Rows } from './finance-remediate-cancelled-invoices';

export const TASK = 'FIN-9.7';

export const DECISIONS = {
  ACCOUNT_SCHOOL_MISMATCH: ['transfer', 'billed_in_error', 'test_data', 'keep_both'],
  PAID_AT_INVALID: ['test_data', 'voided_keep'],
} as const;

export type DispositionCheck = keyof typeof DECISIONS;

export interface Args {
  table: string;
  region: string;
  tenant: string;
  apply: boolean;
  actor: string;
  dispositions?: string;
  studentSchools?: string;
}

export function parseArgs(argv: string[]): Args {
  const { get, ...base } = parseTenantArgs(argv);
  return {
    ...base,
    actor: get('--actor') ?? 'disposition-fin-9-7',
    dispositions: get('--dispositions'),
    studentSchools: get('--student-schools'),
  };
}

export interface Entry {
  check: DispositionCheck;
  accountId?: string;
  paymentId?: string;
  decision: string;
  note: string;
}

export function parseEntries(text: string): Entry[] {
  const raw = JSON.parse(text);
  if (!Array.isArray(raw)) throw new Error('dispositions file: expected a JSON array');
  return raw.map((e, i) => {
    const where = `dispositions file, entry ${i}`;
    if (!e || typeof e !== 'object') throw new Error(`${where}: not an object`);
    if (!(e.check in DECISIONS)) throw new Error(`${where}: check must be ${Object.keys(DECISIONS).join(' or ')}`);
    const check = e.check as DispositionCheck;
    const idField = check === 'ACCOUNT_SCHOOL_MISMATCH' ? 'accountId' : 'paymentId';
    if (typeof e[idField] !== 'string' || !e[idField]) throw new Error(`${where}: ${check} needs ${idField}`);
    if (!(DECISIONS[check] as readonly string[]).includes(e.decision)) {
      throw new Error(`${where}: decision for ${check} must be one of ${DECISIONS[check].join(', ')}`);
    }
    if (typeof e.note !== 'string' || e.note.trim().length < 5) throw new Error(`${where}: a note of at least 5 characters is required`);
    return { check, [idField]: e[idField], decision: e.decision, note: e.note.trim() } as Entry;
  });
}

/** The rows the two checks report today, keyed `<check>|<id>`. */
export function openRows(rows: Rows, studentSchools?: Map<string, StudentPlacement>): Map<string, Violation> {
  const out = new Map<string, Violation>();
  for (const v of reconcile(rows.accounts, rows.invoices, rows.ledger, rows.creditNotes, rows.payments, studentSchools)) {
    if (v.check === 'ACCOUNT_SCHOOL_MISMATCH' && v.accountId) out.set(`${v.check}|${v.accountId}`, v);
    if (v.check === 'PAID_AT_INVALID' && v.paymentId) out.set(`${v.check}|${v.paymentId}`, v);
  }
  return out;
}

export interface PlannedNote {
  entry: Entry;
  row: Record<string, unknown>;
  violation: Violation;
}

export interface Plan {
  notes: PlannedNote[];
  /** File entries that name no row the check reports today: the file is refused. */
  unmatched: Entry[];
  /** Reported rows the file does not cover. */
  open: Violation[];
}

export function plan(rows: Rows, entries: Entry[], studentSchools?: Map<string, StudentPlacement>): Plan {
  const open = openRows(rows, studentSchools);
  const accounts = new Map(rows.accounts.map((a) => [a.accountId, a as Record<string, unknown>]));
  const payments = new Map(rows.payments.filter((p) => p.paymentId).map((p) => [p.paymentId!, p as unknown as Record<string, unknown>]));
  const notes: PlannedNote[] = [];
  const unmatched: Entry[] = [];
  const covered = new Set<string>();
  for (const entry of entries) {
    const id = entry.accountId ?? entry.paymentId!;
    const k = `${entry.check}|${id}`;
    const violation = open.get(k);
    const row = entry.check === 'ACCOUNT_SCHOOL_MISMATCH' ? accounts.get(id) : payments.get(id);
    if (!violation || !row || covered.has(k)) { unmatched.push(entry); continue; }
    covered.add(k);
    notes.push({ entry, row, violation });
  }
  return { notes, unmatched, open: [...open].filter(([k]) => !covered.has(k)).map(([, v]) => v) };
}

export function buildUpdate(table: string, n: PlannedNote, actor: string, now: string): ConstructorParameters<typeof UpdateCommand>[0] {
  return {
    TableName: table,
    Key: { tenantId: n.row.tenantId, entityKey: n.row.entityKey },
    UpdateExpression: 'SET dispositions = list_append(if_not_exists(dispositions, :none), :d), updatedAt = :now, #v = #v + :one',
    ConditionExpression: 'attribute_exists(entityKey) AND #v = :version',
    ExpressionAttributeNames: { '#v': 'version' },
    ExpressionAttributeValues: {
      ':none': [],
      ':d': [{ check: n.entry.check, decision: n.entry.decision, note: n.entry.note, at: now, by: actor, task: TASK }],
      ':now': now,
      ':one': 1,
      ':version': n.row.version,
    },
  };
}

export type Outcome = 'needs_disposition' | 'would_write' | 'written' | 'skipped_changed' | 'refused';

export const CSV_HEADER = 'check,tenantId,accountId,paymentId,schoolId,studentId,decision,outcome,detail';

const csv = (cells: (string | number | undefined)[]) =>
  cells.map((c) => {
    const s = c === undefined ? '' : String(c);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(',');

export async function run(
  doc: Pick<DynamoDBDocumentClient, 'send'>,
  args: Args,
  out: (line: string) => void,
  readFile: (p: string) => string = (p) => fs.readFileSync(p, 'utf8'),
  clock: () => Date = () => new Date(),
): Promise<{ counts: Record<Outcome, number>; exitCode: 0 | 2 }> {
  const rows = await loadRows(doc, args.table, args.tenant);
  const studentSchools = args.studentSchools ? parseStudentSchools(readFile(args.studentSchools)) : undefined;
  const entries = args.dispositions ? parseEntries(readFile(args.dispositions)) : [];
  const p = plan(rows, entries, studentSchools);
  const counts: Record<Outcome, number> = { needs_disposition: 0, would_write: 0, written: 0, skipped_changed: 0, refused: 0 };
  const now = clock().toISOString();
  out(CSV_HEADER);
  const line = (v: Violation, decision: string | undefined, outcome: Outcome) => {
    counts[outcome] += 1;
    out(csv([v.check, v.tenantId, v.accountId, v.paymentId, v.schoolId, v.studentId, decision, outcome, v.detail]));
  };
  for (const e of p.unmatched) {
    counts.refused += 1;
    out(csv([e.check, args.tenant, e.accountId, e.paymentId, '', '', e.decision, 'refused', 'the check does not report this row today, or it is named twice']));
  }
  const refused = p.unmatched.length > 0;
  for (const n of p.notes) {
    if (refused) { line(n.violation, n.entry.decision, 'refused'); continue; }
    if (!args.apply) { line(n.violation, n.entry.decision, 'would_write'); continue; }
    try {
      await doc.send(new UpdateCommand(buildUpdate(args.table, n, args.actor, now)));
      line(n.violation, n.entry.decision, 'written');
    } catch (e) {
      if ((e as Error).name !== 'ConditionalCheckFailedException') throw e;
      line(n.violation, n.entry.decision, 'skipped_changed');
    }
  }
  for (const v of p.open) line(v, undefined, 'needs_disposition');
  return { counts, exitCode: refused || counts.skipped_changed > 0 || p.open.length > 0 ? 2 : 0 };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }), { marshallOptions: { removeUndefinedValues: true } });
  process.stderr.write(`[dispositions] table=${args.table} region=${args.region} scope=tenant mode=${args.apply ? 'APPLY' : 'dry-run'}\n`);
  const { counts, exitCode } = await run(doc, args, (l) => console.log(l));
  process.stderr.write(`[dispositions] ${Object.entries(counts).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`).join(' ') || 'nothing reported'}\n`);
  process.exit(exitCode);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[dispositions] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
