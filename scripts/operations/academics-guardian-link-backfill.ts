/// <reference types="node" />
/**
 * CORE-5.B04 — write the `GUARDIAN_LINK#{userId}#{studentId}` row for every
 * guardian already linked to a portal user.
 *
 * From 5.B03 on, linking a guardian writes the row in the same transaction as
 * the guardian's `userId`. Guardians linked before that have only the
 * `userId`; parent scope moves onto the rows in 5.B05, so they must exist
 * first.
 *
 * Usage (DRY RUN by default — makes no writes):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/academics-guardian-link-backfill.ts \
 *     --tenant <tenantId> --region <region> \
 *     [--table edforge-academics-basic] [--identity-table edforge-identity-basic] \
 *     [--apply --confirm <tenant name> [--production]]
 *
 * Guards:
 *   - the tenant must have an identity METADATA row with a `tenantTag`;
 *   - `--apply` needs `--confirm` with the tenant name exactly as in METADATA;
 *   - a `production`-tagged tenant also needs `--production`.
 *
 * Every student is covered, whatever its status, as 5.B03 writes the row for
 * any link. Each row is put only if it does not exist, so a re-run, or a link 5.B03
 * wrote meanwhile, is left alone. Output is counts only: linked guardians,
 * rows present, rows written, guardians flagged with portal access but no
 * user, guardians with a user but no flag, and link rows no guardian names
 * (reported, not deleted; 5.B05 cross-checks every row against the student).
 * Exit 0 nothing left to write, 2 rows to write (dry run), 1 error.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { createGuardianLink, type GuardianLink } from '../../server/application/microservices/academics/src/common/entities/guardian-link.entity';

export interface StudentRow {
  tenantId: string;
  entityKey: string;
  studentId: string;
  primarySchoolId?: string;
  guardians?: Array<{ guardianId: string; userId?: string; hasPortalAccess?: boolean }>;
}

export interface LinkRow {
  tenantId: string;
  entityKey: string;
}

export interface Plan {
  linked: number;
  present: number;
  toWrite: GuardianLink[];
  flagWithoutUser: number;
  userWithoutFlag: number;
  orphanRows: number;
}

export const BACKFILL_ACTOR = 'system:guardian-link-backfill';

export function planBackfill(tenantId: string, students: StudentRow[], links: LinkRow[], now: string): Plan {
  const existing = new Set(links.map((l) => l.entityKey));
  const expected = new Set<string>();
  const plan: Plan = { linked: 0, present: 0, toWrite: [], flagWithoutUser: 0, userWithoutFlag: 0, orphanRows: 0 };
  for (const s of students) {
    for (const g of s.guardians ?? []) {
      if (!g.userId) {
        if (g.hasPortalAccess) plan.flagWithoutUser++;
        continue;
      }
      if (!g.hasPortalAccess) plan.userWithoutFlag++;
      const link = createGuardianLink(
        tenantId,
        { userId: g.userId, studentId: s.studentId, guardianId: g.guardianId, schoolId: s.primarySchoolId ?? '' },
        BACKFILL_ACTOR,
        now,
      );
      if (expected.has(link.entityKey)) continue;
      expected.add(link.entityKey);
      plan.linked++;
      if (existing.has(link.entityKey)) plan.present++;
      else plan.toWrite.push(link);
    }
  }
  plan.orphanRows = [...existing].filter((k) => !expected.has(k)).length;
  return plan;
}

export function putFor(table: string, link: GuardianLink): PutCommand {
  return new PutCommand({ TableName: table, Item: link, ConditionExpression: 'attribute_not_exists(entityKey)' });
}

export interface Args {
  table: string;
  identityTable: string;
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
  return {
    table: get('--table') ?? 'edforge-academics-basic',
    identityTable: get('--identity-table') ?? 'edforge-identity-basic',
    region,
    tenant,
    apply,
    confirm,
    production: argv.includes('--production'),
  };
}

export function assertTenant(metadata: { name?: string; tenantTag?: string } | undefined, args: Pick<Args, 'apply' | 'confirm' | 'production'>): void {
  if (!metadata) throw new Error('Refusing: the tenant has no identity METADATA row');
  if (!metadata.tenantTag) throw new Error('Refusing: the tenant has no tenantTag');
  if (!args.apply) return;
  if (args.confirm !== metadata.name) throw new Error('Refusing --apply: --confirm must be the tenant name exactly');
  if (metadata.tenantTag === 'production' && !args.production) throw new Error('Refusing --apply: a production tenant also needs --production');
}

async function queryAll<T>(doc: DynamoDBDocumentClient, table: string, tenantId: string, prefix: string, entityType: string): Promise<T[]> {
  const out: T[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: 'tenantId = :tenant AND begins_with(entityKey, :p)',
        FilterExpression: 'entityType = :t',
        ExpressionAttributeValues: { ':tenant': tenantId, ':p': prefix, ':t': entityType },
        ExclusiveStartKey: startKey,
      }),
    );
    out.push(...((page.Items ?? []) as T[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return out;
}

export const loadStudents = (doc: DynamoDBDocumentClient, args: Pick<Args, 'table' | 'tenant'>) =>
  queryAll<StudentRow>(doc, args.table, args.tenant, 'STUDENT#', 'STUDENT');

export const loadLinks = (doc: DynamoDBDocumentClient, args: Pick<Args, 'table' | 'tenant'>) =>
  queryAll<LinkRow>(doc, args.table, args.tenant, 'GUARDIAN_LINK#', 'GUARDIAN_LINK');

/** Puts each row; one that appeared meanwhile is counted as present, anything else is rethrown. */
export async function applyPlan(doc: DynamoDBDocumentClient, table: string, links: GuardianLink[]): Promise<{ written: number; appeared: number }> {
  let written = 0;
  let appeared = 0;
  for (const link of links) {
    try {
      await doc.send(putFor(table, link));
      written++;
    } catch (e: unknown) {
      if ((e as { name?: string }).name === 'ConditionalCheckFailedException') appeared++;
      else throw e;
    }
  }
  return { written, appeared };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  const meta = await doc.send(new GetCommand({ TableName: args.identityTable, Key: { tenantId: args.tenant, entityKey: 'METADATA' } }));
  assertTenant(meta.Item as { name?: string; tenantTag?: string } | undefined, args);
  process.stderr.write(`[guardian-link-backfill] tag=${meta.Item?.tenantTag} mode=${args.apply ? 'apply' : 'dry-run'}\n`);
  const plan = planBackfill(args.tenant, await loadStudents(doc, args), await loadLinks(doc, args), new Date().toISOString());
  const result = args.apply ? await applyPlan(doc, args.table, plan.toWrite) : { written: 0, appeared: 0 };
  process.stderr.write(
    `[guardian-link-backfill] linked=${plan.linked} present=${plan.present} to-write=${plan.toWrite.length} written=${result.written} ` +
      `appeared-meanwhile=${result.appeared} flag-without-user=${plan.flagWithoutUser} user-without-flag=${plan.userWithoutFlag} ` +
      `orphan-rows=${plan.orphanRows}\n`,
  );
  if (!args.apply && plan.toWrite.length) process.stderr.write('[guardian-link-backfill] dry run — add --apply --confirm <tenant name> to write\n');
  process.exit(plan.toWrite.length === 0 || args.apply ? 0 : 2);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[guardian-link-backfill] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
