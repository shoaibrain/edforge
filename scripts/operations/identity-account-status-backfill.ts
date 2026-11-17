/// <reference types="node" />
/**
 * CORE-8.B02 (LC-10; reconcile R2) — move USER rows that are still
 * `pending` although the user has signed in (`lastLoginAt` set) to `active`.
 *
 * From 8.B01 on, the first sign-in activates a pending account. Accounts
 * that signed in before that stayed `pending`, which the account status
 * (8.B01) already reads as active; this makes the row agree, so the
 * last-admin count and every status filter see them.
 *
 * Usage (DRY RUN by default — makes no writes):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/identity-account-status-backfill.ts \
 *     --tenant <tenantId> --region <region> [--table edforge-identity-basic] \
 *     [--apply --confirm <tenant name> [--production]]
 *
 * Guards:
 *   - the tenant must have an identity METADATA row with a `tenantTag`;
 *   - `--apply` needs `--confirm` with the tenant name exactly as in METADATA;
 *   - a `production`-tagged tenant also needs `--production`.
 *
 * Each row is updated only while it is still `pending` with a sign-in, so a
 * re-run, or a sign-in that activated it meanwhile, is left alone. Output is
 * counts only. Afterwards, core-iam-reconcile.ts should report R2 = 0.
 * Exit 0 nothing left to do, 2 rows to fix (dry run), 1 error.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

export const BACKFILL_ACTOR = 'system:account-status-backfill';

export interface UserRow {
  tenantId: string;
  entityKey: string;
  status?: string;
  lastLoginAt?: string;
}

export interface Plan {
  users: number;
  pending: number;
  toActivate: UserRow[];
}

/** Pending rows with a sign-in are the R2 drift; pending rows without one are real invitations and stay. */
export function planBackfill(users: UserRow[]): Plan {
  const pending = users.filter((u) => u.status === 'pending');
  return { users: users.length, pending: pending.length, toActivate: pending.filter((u) => !!u.lastLoginAt) };
}

export function activateCommand(table: string, user: UserRow, now: string): UpdateCommand {
  return new UpdateCommand({
    TableName: table,
    Key: { tenantId: user.tenantId, entityKey: user.entityKey },
    UpdateExpression: 'SET #status = :active, activatedAt = if_not_exists(activatedAt, :at), updatedAt = :now, updatedBy = :by',
    ConditionExpression: '#status = :pending AND attribute_exists(lastLoginAt)',
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: { ':active': 'active', ':pending': 'pending', ':at': user.lastLoginAt, ':now': now, ':by': BACKFILL_ACTOR },
  });
}

export interface Args {
  table: string;
  region: string;
  tenant: string;
  apply: boolean;
  confirm?: string;
  production: boolean;
}

export function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return v;
  };
  const region = get('--region');
  const tenant = get('--tenant');
  if (!region) throw new Error('Missing required arg: --region');
  if (!tenant) throw new Error('Missing required arg: --tenant (one tenant per run)');
  const apply = argv.includes('--apply');
  const confirm = get('--confirm');
  if (apply && !confirm) throw new Error('--apply needs --confirm <tenant name>');
  return { table: get('--table') ?? 'edforge-identity-basic', region, tenant, apply, confirm, production: argv.includes('--production') };
}

export function assertTenant(metadata: { name?: string; tenantTag?: string } | undefined, args: Pick<Args, 'apply' | 'confirm' | 'production'>): void {
  if (!metadata) throw new Error('Refusing: the tenant has no identity METADATA row');
  if (!metadata.tenantTag) throw new Error('Refusing: the tenant has no tenantTag');
  if (!args.apply) return;
  if (args.confirm !== metadata.name) throw new Error('Refusing --apply: --confirm must be the tenant name exactly');
  if (metadata.tenantTag === 'production' && !args.production) throw new Error('Refusing --apply: a production tenant also needs --production');
}

export async function loadUsers(doc: Pick<DynamoDBDocumentClient, 'send'>, table: string, tenantId: string): Promise<UserRow[]> {
  const out: UserRow[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(new QueryCommand({
      TableName: table,
      KeyConditionExpression: 'tenantId = :tenant AND begins_with(entityKey, :p)',
      FilterExpression: 'entityType = :t',
      ExpressionAttributeValues: { ':tenant': tenantId, ':p': 'USER#', ':t': 'USER' },
      ExclusiveStartKey: startKey,
    }));
    out.push(...((page.Items ?? []) as UserRow[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return out;
}

/** Updates each row; one that changed meanwhile is counted, anything else is rethrown. */
export async function applyPlan(doc: Pick<DynamoDBDocumentClient, 'send'>, table: string, users: UserRow[], now: string): Promise<{ activated: number; changedMeanwhile: number }> {
  let activated = 0;
  let changedMeanwhile = 0;
  for (const user of users) {
    try {
      await doc.send(activateCommand(table, user, now));
      activated++;
    } catch (e: unknown) {
      if ((e as { name?: string }).name === 'ConditionalCheckFailedException') changedMeanwhile++;
      else throw e;
    }
  }
  return { activated, changedMeanwhile };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  const meta = await doc.send(new GetCommand({ TableName: args.table, Key: { tenantId: args.tenant, entityKey: 'METADATA' } }));
  assertTenant(meta.Item as { name?: string; tenantTag?: string } | undefined, args);
  process.stderr.write(`[account-status-backfill] tag=${meta.Item?.tenantTag} mode=${args.apply ? 'apply' : 'dry-run'}\n`);
  const plan = planBackfill(await loadUsers(doc, args.table, args.tenant));
  const result = args.apply ? await applyPlan(doc, args.table, plan.toActivate, new Date().toISOString()) : { activated: 0, changedMeanwhile: 0 };
  console.log(`users=${plan.users} pending=${plan.pending} pending-with-sign-in=${plan.toActivate.length} activated=${result.activated} changed-meanwhile=${result.changedMeanwhile}`);
  if (!args.apply && plan.toActivate.length) process.stderr.write('[account-status-backfill] dry run — add --apply --confirm <tenant name> to write\n');
  if (args.apply) process.stderr.write('[account-status-backfill] now run core-iam-reconcile.ts: R2 should be 0\n');
  process.exit(plan.toActivate.length === 0 || args.apply ? 0 : 2);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[account-status-backfill] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
