/// <reference types="node" />
/**
 * FIN-AG.3 — family financial agreements data report (read-only).
 *
 * Runs the agreement checks reconcile() carries (server/lib/finance-
 * reconciliation/agreements.ts) on one school, or one tenant:
 *   AGREEMENT_DATE_OUT_OF_RANGE, AGREEMENT_NEVER_PRICED,
 *   CATALOG_LINE_UNDER_AGREEMENT, AGREEMENT_LOCK_ORPHANED.
 * The owner runs it on the pilot before and after the Wave 1b repair
 * (FIN-AG.4): the target is 0 out-of-range active agreements and every
 * CATALOG_LINE_UNDER_AGREEMENT signed off.
 *
 * Safety:
 *   - read-only: there is no --apply, and only Query (or Scan) is sent;
 *   - scoped: --tenant and --school are required. --all-schools widens to
 *     the tenant (still a Query on the tenant's partition). --all-tenants is
 *     the only mode that Scans, and it must be asked for;
 *   - sanitised: stdout is counts only. --show-ids adds one line per finding
 *     with tenant, school, agreement, student and invoice ids: keep that
 *     output in ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}, never in the repo.
 *
 * Usage:
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/finance-agreements-report.ts \
 *     --table edforge-finance-basic --region <region> --tenant <tenantId> --school <schoolId> \
 *     [--all-schools] [--show-ids]
 *   ... --table edforge-finance-basic --region <region> --all-tenants [--show-ids]
 *
 * Output (stdout): `check,count` CSV, one row per check plus `schools` and
 * `agreements`; with --show-ids, then `finding,...` rows. Exit 0, or 1 on a
 * runtime failure. Findings are not a failure.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import {
  AGREEMENT_CHECKS,
  checkAgreements,
  type AgreementCheck,
  type AgreementFinding,
  type AgreementInvoiceRow,
  type AgreementLockRow,
  type AgreementRow,
  type AgreementRows,
} from '../../server/lib/finance-reconciliation/agreements';

export interface Args {
  table: string;
  region: string;
  scope: { kind: 'school'; tenant: string; school: string } | { kind: 'tenant'; tenant: string } | { kind: 'all-tenants' };
  showIds: boolean;
}

export function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  if (argv.includes('--apply')) throw new Error('This report is read-only: there is no --apply');
  const table = get('--table');
  const region = get('--region');
  if (!table) throw new Error('Missing required arg: --table');
  if (!region) throw new Error('Missing required arg: --region');
  const showIds = argv.includes('--show-ids');
  const tenant = get('--tenant');
  const school = get('--school');
  if (argv.includes('--all-tenants')) {
    if (tenant || school) throw new Error('--all-tenants takes no --tenant or --school');
    return { table, region, scope: { kind: 'all-tenants' }, showIds };
  }
  if (!tenant) throw new Error('Missing required arg: --tenant (or --all-tenants)');
  if (argv.includes('--all-schools')) {
    if (school) throw new Error('--all-schools takes no --school');
    return { table, region, scope: { kind: 'tenant', tenant }, showIds };
  }
  if (!school) throw new Error('Missing required arg: --school (or --all-schools)');
  return { table, region, scope: { kind: 'school', tenant, school }, showIds };
}

type Sender = Pick<DynamoDBDocumentClient, 'send'>;

const SOURCES = [
  { entityType: 'AGREEMENT', prefix: 'AGREEMENT#' },
  { entityType: 'AGREEMENT_ACTIVE_LOCK', prefix: 'AGREEMENT_ACTIVE_LOCK#' },
  { entityType: 'INVOICE', prefix: 'INVOICE#' },
  { entityType: 'FEE_STRUCTURE', prefix: 'FEE_STRUCTURE#' },
] as const;

type Item = Record<string, any>;

async function drain(doc: Sender, command: (startKey?: Record<string, unknown>) => QueryCommand | ScanCommand): Promise<Item[]> {
  const out: Item[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = (await doc.send(command(startKey) as QueryCommand)) as { Items?: Item[]; LastEvaluatedKey?: Record<string, unknown> };
    out.push(...(page.Items ?? []));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return out;
}

/** Every row the checks read, by Query on the tenant partition (or Scan for --all-tenants). */
export async function loadRows(doc: Sender, args: Args): Promise<Item[]> {
  const { scope, table } = args;
  if (scope.kind === 'all-tenants') {
    return drain(doc, (startKey) => new ScanCommand({
      TableName: table,
      FilterExpression: 'entityType IN (:a, :l, :i, :f)',
      ExpressionAttributeValues: { ':a': 'AGREEMENT', ':l': 'AGREEMENT_ACTIVE_LOCK', ':i': 'INVOICE', ':f': 'FEE_STRUCTURE' },
      ExclusiveStartKey: startKey,
    }));
  }
  const out: Item[] = [];
  for (const source of SOURCES) {
    const prefix = scope.kind === 'school' ? `${source.prefix}${scope.school}#` : source.prefix;
    out.push(...await drain(doc, (startKey) => new QueryCommand({
      TableName: table,
      KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
      FilterExpression: 'entityType = :type',
      ExpressionAttributeValues: { ':t': scope.tenant, ':p': prefix, ':type': source.entityType },
      ExclusiveStartKey: startKey,
    })));
  }
  return out;
}

/** One AgreementRows per tenant. */
export function toRows(items: Item[]): Map<string, AgreementRows> {
  const byTenant = new Map<string, AgreementRows>();
  const rowsFor = (tenantId: string) => {
    let rows = byTenant.get(tenantId);
    if (!rows) {
      rows = { agreements: [], locks: [], invoices: [], feeTypes: new Map() };
      byTenant.set(tenantId, rows);
    }
    return rows;
  };
  for (const item of items) {
    const rows = rowsFor(item.tenantId);
    if (item.entityType === 'AGREEMENT') rows.agreements.push(item as AgreementRow);
    else if (item.entityType === 'AGREEMENT_ACTIVE_LOCK') rows.locks.push(item as AgreementLockRow);
    else if (item.entityType === 'INVOICE') rows.invoices.push(item as AgreementInvoiceRow);
    else if (item.entityType === 'FEE_STRUCTURE' && item.feeStructureId && item.feeType) rows.feeTypes.set(item.feeStructureId, item.feeType);
  }
  return byTenant;
}

export interface Report {
  counts: Record<AgreementCheck, number>;
  schools: number;
  agreements: number;
  findings: AgreementFinding[];
}

export async function run(doc: Sender, args: Args, out: (line: string) => void): Promise<Report> {
  const byTenant = toRows(await loadRows(doc, args));
  const findings: AgreementFinding[] = [];
  const schools = new Set<string>();
  let agreements = 0;
  for (const rows of byTenant.values()) {
    findings.push(...checkAgreements(rows));
    agreements += rows.agreements.length;
    for (const a of rows.agreements) schools.add(`${a.tenantId}#${a.schoolId}`);
  }
  const counts = Object.fromEntries(AGREEMENT_CHECKS.map((c) => [c, 0])) as Record<AgreementCheck, number>;
  for (const f of findings) counts[f.check] += 1;

  out('check,count');
  for (const c of AGREEMENT_CHECKS) out(`${c},${counts[c]}`);
  out(`schools,${schools.size}`);
  out(`agreements,${agreements}`);
  if (args.showIds) {
    out('finding,check,tenantId,schoolId,agreementId,studentId,invoiceId,actual,detail');
    for (const f of findings) {
      out(['finding', f.check, f.tenantId, f.schoolId, f.agreementId ?? '', f.studentId ?? '', f.invoiceId ?? '', f.actual, JSON.stringify(f.detail)].join(','));
    }
  }
  return { counts, schools: schools.size, agreements, findings };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  process.stderr.write(`[agreements-report] table=${args.table} region=${args.region} scope=${args.scope.kind} (read-only)\n`);
  const report = await run(doc, args, (l) => console.log(l));
  process.stderr.write(`[agreements-report] findings=${report.findings.length} agreements=${report.agreements}\n`);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[agreements-report] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
