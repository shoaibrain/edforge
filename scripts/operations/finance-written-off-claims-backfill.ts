/// <reference types="node" />
/**
 * Finance written-off period claims backfill (#1877): before the fix, writing
 * an invoice off deleted its INVOICE_PERIOD claims, so the month could be billed
 * again. The written-off invoice still lists its claim keys (`periodClaimKeys`);
 * this puts each missing claim row back, so bulk and single generation see the
 * month as billed again.
 *
 * A claim already held by a different invoice means the month was re-billed:
 * that pair is reported (and listed with --list) for the school to resolve, never
 * changed. A written-off invoice with no `periodClaimKeys` (older than the claims)
 * is counted and left alone.
 *
 * Usage (DRY RUN by default — makes no writes):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/finance-written-off-claims-backfill.ts \
 *     --table edforge-finance-basic --region <region> --tenant <tenantId> [--apply] [--list]
 *
 * `--apply` puts each claim with attribute_not_exists, so a claim written
 * meanwhile is never overwritten. `--list` prints invoiceKey,claimKey,state as CSV.
 * Running it against any environment needs the owner's approval; keep the CSV in a
 * private path such as ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}.
 * Exit codes: 0 nothing to do or all done; 2 dry run with planned changes, or
 * apply with skips; 1 error.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';

export interface InvoiceRow {
  entityKey: string;
  invoiceId: string;
  status?: string;
  isActive?: boolean;
  periodClaimKeys?: string[];
  createdAt?: string;
}
export interface ClaimRow { entityKey: string; invoiceId?: string }

export interface Plan {
  put: Array<{ invoiceKey: string; invoiceId: string; claimKey: string; createdAt?: string }>;
  rebilled: Array<{ invoiceKey: string; claimKey: string; heldBy?: string }>;
  noClaimKeys: number;
  alreadyClaimed: number;
}

/** Which claims to put back. Pure. */
export function planClaims(invoices: InvoiceRow[], claims: ClaimRow[]): Plan {
  const held = new Map(claims.map((c) => [c.entityKey, c.invoiceId]));
  const plan: Plan = { put: [], rebilled: [], noClaimKeys: 0, alreadyClaimed: 0 };
  for (const inv of invoices) {
    if (inv.status !== 'written_off' || inv.isActive === false) continue;
    if (!inv.periodClaimKeys?.length) { plan.noClaimKeys++; continue; }
    for (const claimKey of inv.periodClaimKeys) {
      if (!held.has(claimKey)) plan.put.push({ invoiceKey: inv.entityKey, invoiceId: inv.invoiceId, claimKey, createdAt: inv.createdAt });
      else if (held.get(claimKey) === inv.invoiceId) plan.alreadyClaimed++;
      else plan.rebilled.push({ invoiceKey: inv.entityKey, claimKey, heldBy: held.get(claimKey) });
    }
  }
  return plan;
}

export function summarize(plan: Plan): Record<string, number> {
  return { toPut: plan.put.length, rebilled: plan.rebilled.length, noClaimKeys: plan.noClaimKeys, alreadyClaimed: plan.alreadyClaimed };
}

export function putFor(table: string, tenant: string, fix: Plan['put'][number]): PutCommand {
  return new PutCommand({
    TableName: table,
    Item: { tenantId: tenant, entityKey: fix.claimKey, entityType: 'INVOICE_PERIOD', invoiceId: fix.invoiceId, createdAt: fix.createdAt ?? new Date().toISOString() },
    ConditionExpression: 'attribute_not_exists(entityKey)',
  });
}

export interface Args { table: string; region: string; tenant: string; apply: boolean; list: boolean }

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
  const tenant = get('--tenant');
  if (!table) throw new Error('Missing required arg: --table');
  if (!region) throw new Error('Missing required arg: --region');
  if (!tenant) throw new Error('Missing required arg: --tenant (one tenant per run)');
  return { table, region, tenant, apply: argv.includes('--apply'), list: argv.includes('--list') };
}

async function loadAll<T>(doc: DynamoDBDocumentClient, args: Args, prefix: string, entityType: string): Promise<T[]> {
  const out: T[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(new QueryCommand({
      TableName: args.table,
      KeyConditionExpression: 'tenantId = :tenant AND begins_with(entityKey, :p)',
      FilterExpression: 'entityType = :t',
      ExpressionAttributeValues: { ':tenant': args.tenant, ':p': prefix, ':t': entityType },
      ExclusiveStartKey: startKey,
    }));
    out.push(...((page.Items ?? []) as T[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  const [invoices, claims] = await Promise.all([
    loadAll<InvoiceRow>(doc, args, 'INVOICE#', 'INVOICE'),
    loadAll<ClaimRow>(doc, args, 'INVOICE_PERIOD#', 'INVOICE_PERIOD'),
  ]);
  const plan = planClaims(invoices, claims);
  console.log(JSON.stringify({ mode: args.apply ? 'apply' : 'dry-run', ...summarize(plan) }));
  if (args.list) {
    console.log('invoiceKey,claimKey,state');
    for (const f of plan.put) console.log(`${f.invoiceKey},${f.claimKey},to-put`);
    for (const f of plan.rebilled) console.log(`${f.invoiceKey},${f.claimKey},rebilled-held-by-${f.heldBy ?? 'unknown'}`);
  }
  if (!args.apply) process.exit(plan.put.length === 0 ? 0 : 2);
  let skipped = 0;
  for (const fix of plan.put) {
    try {
      await doc.send(putFor(args.table, args.tenant, fix));
    } catch (e: unknown) {
      if ((e as { name?: string }).name === 'ConditionalCheckFailedException') skipped++;
      else throw e;
    }
  }
  console.log(JSON.stringify({ applied: plan.put.length - skipped, skippedChanged: skipped }));
  process.exit(skipped === 0 ? 0 : 2);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
