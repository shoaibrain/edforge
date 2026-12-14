/// <reference types="node" />
/**
 * CLI for the finance balance reconciliation. The checks themselves, and why
 * each one is needed, live in server/lib/finance-reconciliation/reconcile.ts,
 * shared with the scheduled reconciliation function (FIN-9.2, FIN-9.3).
 *
 * Usage (read-only — makes NO writes):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/finance-balance-reconciliation.ts \
 *     --table edforge-finance-basic --region ap-south-1 --tenant <tenantId>
 *
 * `--tenant` is required; pass `--all-tenants` instead to scan the whole
 * pooled table deliberately. `--student-schools <json>` (an academics export,
 * [{ studentId, schoolId, previousSchoolIds? }], previousSchoolIds from the
 * student's enrollment history) adds the academics side of
 * ACCOUNT_SCHOOL_MISMATCH and recognises transfers. `--acknowledge <json>`
 * ([{ check, entryId }]) names known violations (OPENING_REVISION_AS_CREDIT
 * carries an entryId) that are left out of the CSV and the exit code and only
 * counted on stderr. Output: CSV of violations on stdout, summary on
 * stderr. Exit 0 clean, 2 violations found, 1 runtime error — the same
 * contract as finance-ledger-integrity-check.ts. Tee raw output to a private
 * path such as ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}; it carries
 * tenant and account identifiers and must not be committed.
 */

import * as fs from 'fs';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  QueryCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  CSV_HEADER,
  countAppliedCreditNotes,
  countTransfers,
  csvRow,
  parseStudentSchools,
  reconcile,
  violationToCsv,
  type AccountRow,
  type Check,
  type CreditNoteRow,
  type InvoiceRow,
  type LedgerRow,
  type PaymentRow,
  type Violation,
} from '../../server/lib/finance-reconciliation/reconcile';

// Other scripts import the checks from here, as they did before FIN-9.2.
export {
  CSV_HEADER,
  countAppliedCreditNotes,
  countTransfers,
  csvRow,
  expectedAmountDue,
  isWholePaisa,
  openingEffectiveDateMissing,
  openingRevisionAsCredit,
  paidAtInvalid,
  parseStudentSchools,
  reconcile,
  round2,
  subPaisaStored,
  violationToCsv,
} from '../../server/lib/finance-reconciliation/reconcile';
export type {
  AccountRow,
  Check,
  CreditNoteRow,
  InvoiceRow,
  LedgerRow,
  PaymentRow,
  StudentPlacement,
  Violation,
} from '../../server/lib/finance-reconciliation/reconcile';

interface Args {
  table: string;
  region: string;
  tenant?: string;
  allTenants: boolean;
  /** JSON file: [{ studentId, schoolId }] exported from academics. */
  studentSchools?: string;
  /** JSON file: [{ check, entryId }] — known violations that no longer fail the run. */
  acknowledge?: string;
}

export interface Acknowledged {
  check: Check;
  entryId: string;
}

/** Splits `violations` into those not acknowledged (they decide the exit code) and those that are. */
export function applyAcknowledged(
  violations: Violation[],
  acknowledged: readonly Acknowledged[],
): { open: Violation[]; acknowledged: Violation[] } {
  const known = new Set(acknowledged.map((a) => `${a.check}#${a.entryId}`));
  const out = { open: [] as Violation[], acknowledged: [] as Violation[] };
  for (const v of violations) {
    (v.entryId && known.has(`${v.check}#${v.entryId}`) ? out.acknowledged : out.open).push(v);
  }
  return out;
}

export function parseAcknowledged(json: string): Acknowledged[] {
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed)) throw new Error('--acknowledge file must be a JSON array of { check, entryId }');
  return parsed.map((a, i) => {
    if (!a || typeof a.check !== 'string' || typeof a.entryId !== 'string' || !a.entryId) {
      throw new Error(`--acknowledge entry ${i} needs a check and an entryId`);
    }
    return { check: a.check as Check, entryId: a.entryId };
  });
}

export function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const table = get('--table');
  const region = get('--region');
  if (!table) throw new Error('Missing required arg: --table');
  if (!region) throw new Error('Missing required arg: --region');
  const tenant = get('--tenant');
  const allTenants = argv.includes('--all-tenants');
  // The table is pooled across tenants, so scanning all of it must be a
  // deliberate choice rather than the default.
  if (!tenant && !allTenants) throw new Error('Pass --tenant <id>, or --all-tenants to scan the whole table');
  if (tenant && allTenants) throw new Error('Pass --tenant or --all-tenants, not both');
  return { table, region, tenant, allTenants, studentSchools: get('--student-schools'), acknowledge: get('--acknowledge') };
}

const ENTITY_TYPES = ['BILLING_ACCOUNT', 'INVOICE', 'LEDGER_ENTRY', 'CREDIT_NOTE', 'PAYMENT'] as const;

export async function loadRows(
  doc: DynamoDBDocumentClient,
  args: Args,
): Promise<Record<(typeof ENTITY_TYPES)[number], Record<string, unknown>[]>> {
  const buckets = Object.fromEntries(ENTITY_TYPES.map((t) => [t, [] as Record<string, unknown>[]])) as Record<
    (typeof ENTITY_TYPES)[number],
    Record<string, unknown>[]
  >;
  // Exact `entityType` match on purpose: BILLING_ACCOUNT_LOOKUP rows would be
  // swept in by any prefix match on the sort key.
  const filter = `entityType IN (${ENTITY_TYPES.map((_, i) => `:t${i}`).join(', ')})`;
  const typeValues = Object.fromEntries(ENTITY_TYPES.map((t, i) => [`:t${i}`, t]));

  let startKey: Record<string, unknown> | undefined;
  do {
    const page = args.tenant
      ? await doc.send(new QueryCommand({
          TableName: args.table,
          KeyConditionExpression: 'tenantId = :tenant',
          FilterExpression: filter,
          ExpressionAttributeValues: { ':tenant': args.tenant, ...typeValues },
          ExclusiveStartKey: startKey,
        }))
      : await doc.send(new ScanCommand({
          TableName: args.table,
          FilterExpression: filter,
          ExpressionAttributeValues: typeValues,
          ExclusiveStartKey: startKey,
        }));
    for (const item of page.Items ?? []) {
      const t = item.entityType as (typeof ENTITY_TYPES)[number];
      buckets[t]?.push(item);
    }
    startKey = page.LastEvaluatedKey;
  } while (startKey);

  return buckets;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const ddb = new DynamoDBClient({ region: args.region });
  const doc = DynamoDBDocumentClient.from(ddb, { marshallOptions: { removeUndefinedValues: true } });

  process.stderr.write(
    `[balance-reconciliation] table=${args.table} region=${args.region} ` +
      `scope=${args.tenant ? 'tenant' : 'all-tenants'}\n`,
  );

  const rows = await loadRows(doc, args);
  const accounts = rows.BILLING_ACCOUNT as unknown as AccountRow[];
  const invoices = rows.INVOICE as unknown as InvoiceRow[];
  const ledger = rows.LEDGER_ENTRY as unknown as LedgerRow[];
  const creditNotes = rows.CREDIT_NOTE as unknown as CreditNoteRow[];

  const payments = rows.PAYMENT as unknown as PaymentRow[];

  const studentSchools = args.studentSchools
    ? parseStudentSchools(fs.readFileSync(args.studentSchools, 'utf8'))
    : undefined;
  const all = reconcile(accounts, invoices, ledger, creditNotes, payments, studentSchools);
  const { open: violations, acknowledged } = applyAcknowledged(
    all,
    args.acknowledge ? parseAcknowledged(fs.readFileSync(args.acknowledge, 'utf8')) : [],
  );

  console.log(csvRow(CSV_HEADER));
  for (const v of violations) console.log(violationToCsv(v));

  const byCheck = new Map<Check, number>();
  for (const v of violations) byCheck.set(v.check, (byCheck.get(v.check) ?? 0) + 1);
  process.stderr.write(
    `[balance-reconciliation] accounts=${accounts.length} invoices=${invoices.length} ` +
      `ledgerEntries=${ledger.length} payments=${payments.length} ` +
      `creditNotesApplied=${countAppliedCreditNotes(creditNotes)} ` +
      `transfersRecognised=${countTransfers(accounts, studentSchools)}\n` +
      `[balance-reconciliation] violations=${violations.length}` +
      (violations.length ? ` (${[...byCheck].map(([c, n]) => `${c}=${n}`).join(' ')})` : '') +
      '\n' +
      (acknowledged.length ? `[balance-reconciliation] acknowledged (not in the exit code)=${acknowledged.length}\n` : ''),
  );
  process.exit(violations.length === 0 ? 0 : 2);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[balance-reconciliation] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
