/**
 * #1860 — the owner's yearly platform invoices (whole NPR, no payment gateway).
 *
 *   npx tsx scripts/billing/invoices.ts list [draft|issued]
 *   npx tsx scripts/billing/invoices.ts upgrade <tenantId> --actor <name>
 *   npx tsx scripts/billing/invoices.ts issue <tenantId> <invoiceKey> --actor <name> [--due-days 30] [--accept-incomplete-coverage yes]
 *   npx tsx scripts/billing/invoices.ts mark-paid <tenantId> <invoiceKey> --actor <name> --method cash|bank|cheque|other --paid-on YYYY-MM-DD [--reference "<text>"]
 *   npx tsx scripts/billing/invoices.ts amend <tenantId> <invoiceKey> --actor <name> --peak N --reason "<why>"
 *   npx tsx scripts/billing/invoices.ts void <tenantId> <invoiceKey> --actor <name> --reason "<why>"
 *
 * `upgrade` moves a school to the paid plan (no student cap) and starts its
 * billing year. The nightly plan clock drafts the invoice when the year ends,
 * from the peak daily active-student count; nothing reaches the school until
 * it is issued here. `<invoiceKey>` is the row's sort key as `list` prints it
 * (`INVOICE#2026-12-17`). A draft whose year is missing more than a week of
 * daily counts (`coverageComplete: false` in `list`) is refused by `issue`
 * unless `--accept-incomplete-coverage yes` says the count was checked;
 * `amend --peak N` instead states the year's real peak after checking it
 * (never below the counted one), recomputes the amount and clears the flag. Every action writes an audit row; `--actor` is a
 * short name, never an e-mail address. Needs read and write on the platform
 * table (an operator profile).
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';
import {
  amendInvoice, fiscalYearLabel, issueInvoice, listInvoices, markPaid, PAYMENT_METHODS, upgradeToPaid, voidInvoice,
  type BillingDeps, type PaymentMethod,
} from '../../server/lib/bootstrap-template/lambda/plan-billing';
import { nepalDay } from '../../server/lib/bootstrap-template/lambda/plan-rows';
import { gregorianToBs } from '../../packages/shared-types/src/utils/bikram-sambat';

export const PLATFORM_TABLE = 'edforge-platform-basic';

export type BillingCommand =
  | { action: 'list'; status: 'draft' | 'issued' }
  | { action: 'upgrade'; tenantId: string; actor: string }
  | { action: 'issue'; tenantId: string; invoiceKey: string; actor: string; dueDays?: number; acceptIncompleteCoverage?: boolean }
  | { action: 'mark-paid'; tenantId: string; invoiceKey: string; actor: string; method: PaymentMethod; paidOn: string; reference?: string }
  | { action: 'amend'; tenantId: string; invoiceKey: string; actor: string; peak: number; reason: string }
  | { action: 'void'; tenantId: string; invoiceKey: string; actor: string; reason: string };

const USAGE = [
  'usage: invoices.ts list [draft|issued]',
  '     | upgrade <tenantId> --actor <name>',
  '     | issue <tenantId> <invoiceKey> --actor <name> [--due-days N] [--accept-incomplete-coverage yes]',
  '     | mark-paid <tenantId> <invoiceKey> --actor <name> --method cash|bank|cheque|other --paid-on YYYY-MM-DD [--reference "<text>"]',
  '     | amend <tenantId> <invoiceKey> --actor <name> --peak N --reason "<why>"',
  '     | void <tenantId> <invoiceKey> --actor <name> --reason "<why>"',
].join('\n');

export function parseArgs(argv: string[]): BillingCommand {
  const [action, ...rest] = argv;
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith('--')) flags[rest[i].slice(2)] = rest[++i] ?? '';
    else positional.push(rest[i]);
  }
  const need = (name: string) => {
    if (!flags[name]) throw new Error(USAGE);
    return flags[name];
  };
  if (action === 'list') {
    const status = positional[0] ?? 'draft';
    if (status !== 'draft' && status !== 'issued') throw new Error(USAGE);
    return { action, status };
  }
  const [tenantId, invoiceKey] = positional;
  if (!tenantId) throw new Error(USAGE);
  if (action === 'upgrade') return { action, tenantId, actor: need('actor') };
  if (!invoiceKey) throw new Error(USAGE);
  if (action === 'issue') {
    const due = flags['due-days'];
    if (due !== undefined && !/^\d+$/.test(due)) throw new Error(USAGE);
    const accept = flags['accept-incomplete-coverage'];
    if (accept !== undefined && accept !== 'yes') throw new Error(USAGE);
    return { action, tenantId, invoiceKey, actor: need('actor'), ...(due ? { dueDays: Number(due) } : {}), ...(accept === 'yes' ? { acceptIncompleteCoverage: true } : {}) };
  }
  if (action === 'mark-paid') {
    const method = need('method');
    if (!(PAYMENT_METHODS as readonly string[]).includes(method)) throw new Error(USAGE);
    return {
      action, tenantId, invoiceKey, actor: need('actor'), method: method as PaymentMethod, paidOn: need('paid-on'),
      ...(flags.reference ? { reference: flags.reference } : {}),
    };
  }
  if (action === 'amend') {
    const peak = need('peak');
    if (!/^\d+$/.test(peak)) throw new Error(USAGE);
    return { action, tenantId, invoiceKey, actor: need('actor'), peak: Number(peak), reason: need('reason') };
  }
  if (action === 'void') return { action, tenantId, invoiceKey, actor: need('actor'), reason: need('reason') };
  throw new Error(USAGE);
}

/** The Nepal fiscal year of the Nepal day of `now`, e.g. `2083-84`. */
export function currentFiscalYear(now: Date): string {
  return fiscalYearLabel(gregorianToBs(nepalDay(now)));
}

export async function run(deps: BillingDeps, cmd: BillingCommand): Promise<unknown> {
  switch (cmd.action) {
    case 'list':
      return (await listInvoices(deps, cmd.status)).map((i) => ({
        tenantId: i.pk, invoiceKey: i.sk, status: i.status, invoiceNumber: i.invoiceNumber, periodStartsOn: i.periodStartsOn, periodEndsOn: i.periodEndsOn,
        peakActiveStudents: i.peakActiveStudents, peakOn: i.peakOn, snapshotDays: i.snapshotDays, periodDays: i.periodDays,
        coverageComplete: i.coverageComplete === true, billableStudents: i.billableStudents,
        pricePerStudentNpr: i.pricePerStudentNpr, amountNpr: i.amountNpr, dueOn: i.dueOn,
      }));
    case 'upgrade':
      return upgradeToPaid(deps, cmd.tenantId, cmd.actor);
    case 'issue':
      return issueInvoice(deps, cmd.tenantId, cmd.invoiceKey, cmd.actor, currentFiscalYear(deps.now()), cmd.dueDays, { acceptIncompleteCoverage: cmd.acceptIncompleteCoverage });
    case 'mark-paid':
      await markPaid(deps, cmd.tenantId, cmd.invoiceKey, cmd.actor, { method: cmd.method, paidOn: cmd.paidOn, reference: cmd.reference });
      return { paid: cmd.invoiceKey };
    case 'amend':
      return { amended: cmd.invoiceKey, ...(await amendInvoice(deps, cmd.tenantId, cmd.invoiceKey, cmd.actor, cmd.peak, cmd.reason)) };
    case 'void':
      await voidInvoice(deps, cmd.tenantId, cmd.invoiceKey, cmd.actor, cmd.reason);
      return { voided: cmd.invoiceKey };
  }
}

async function main(): Promise<void> {
  const cmd = parseArgs(process.argv.slice(2));
  const deps: BillingDeps = {
    ddb: DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } }),
    table: PLATFORM_TABLE,
    now: () => new Date(),
    newId: () => randomUUID(),
    log: (m) => console.error(m),
  };
  console.log(JSON.stringify(await run(deps, cmd), null, 2));
}

if (require.main === module) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
