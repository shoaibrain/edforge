/// <reference types="node" />
/**
 * Identity roles consistency — role assignments whose `roles[]` does not
 * contain their primary `role`.
 *
 * Role changes used to write `role` only, leaving the previous role in
 * `roles[]`. Readers now trust `roles[]` only when it contains `role`, so such
 * a row grants just `[role]`; this report lists the rows so they can be
 * rewritten deliberately.
 *
 * Usage (read-only — makes NO writes):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/identity-roles-consistency.ts \
 *     --table edforge-identity-basic --region <region> --tenant <tenantId>
 *
 * `--tenant` is required; pass `--all-tenants` instead to scan the pooled table
 * deliberately. CSV on stdout, counts on stderr. Exit 0 clean, 2 rows found,
 * 1 runtime error. The CSV carries tenant and user ids: write it to a private
 * path such as ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}, never the repo.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';

export interface RoleAssignmentRow {
  tenantId: string;
  userId: string;
  schoolId: string;
  role: string;
  roles?: string[];
  isActive?: boolean;
}

export interface StaleRow {
  tenantId: string;
  userId: string;
  schoolId: string;
  role: string;
  roles: string[];
  isActive: boolean;
}

/** Rows whose non-empty `roles[]` does not contain `role`. */
export function findStaleRoles(rows: RoleAssignmentRow[]): StaleRow[] {
  return rows
    .filter((r) => Array.isArray(r.roles) && r.roles.length > 0 && !r.roles.includes(r.role))
    .map((r) => ({
      tenantId: r.tenantId,
      userId: r.userId,
      schoolId: r.schoolId,
      role: r.role,
      roles: r.roles as string[],
      isActive: r.isActive !== false,
    }));
}

export function csvRow(values: (string | number | boolean | undefined)[]): string {
  return values
    .map((v) => {
      const s = v === undefined || v === null ? '' : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    })
    .join(',');
}

export const CSV_HEADER = ['tenantId', 'userId', 'schoolId', 'role', 'roles', 'isActive'];

export function staleRowToCsv(r: StaleRow): string {
  return csvRow([r.tenantId, r.userId, r.schoolId, r.role, r.roles.join('|'), r.isActive]);
}

export interface Args {
  table: string;
  region: string;
  tenant?: string;
  allTenants: boolean;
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
  if (!tenant && !allTenants) throw new Error('Pass --tenant <id>, or --all-tenants to scan the whole table');
  if (tenant && allTenants) throw new Error('Pass --tenant or --all-tenants, not both');
  return { table, region, tenant, allTenants };
}

export async function loadRoleAssignments(doc: DynamoDBDocumentClient, args: Args): Promise<RoleAssignmentRow[]> {
  const out: RoleAssignmentRow[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = args.tenant
      ? await doc.send(
          new QueryCommand({
            TableName: args.table,
            KeyConditionExpression: 'tenantId = :tenant',
            FilterExpression: 'entityType = :t',
            ExpressionAttributeValues: { ':tenant': args.tenant, ':t': 'ROLE_ASSIGNMENT' },
            ExclusiveStartKey: startKey,
          }),
        )
      : await doc.send(
          new ScanCommand({
            TableName: args.table,
            FilterExpression: 'entityType = :t',
            ExpressionAttributeValues: { ':t': 'ROLE_ASSIGNMENT' },
            ExclusiveStartKey: startKey,
          }),
        );
    out.push(...((page.Items ?? []) as RoleAssignmentRow[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  process.stderr.write(
    `[roles-consistency] table=${args.table} region=${args.region} scope=${args.tenant ? 'tenant' : 'all-tenants'}\n`,
  );
  const rows = await loadRoleAssignments(doc, args);
  const stale = findStaleRoles(rows);
  console.log(csvRow(CSV_HEADER));
  for (const r of stale) console.log(staleRowToCsv(r));
  process.stderr.write(
    `[roles-consistency] assignments=${rows.length} stale=${stale.length} staleActive=${stale.filter((r) => r.isActive).length}\n`,
  );
  process.exit(stale.length === 0 ? 0 : 2);
}

if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(`[roles-consistency] FATAL: ${(e as Error)?.message ?? e}\n`);
    process.exit(1);
  });
}
