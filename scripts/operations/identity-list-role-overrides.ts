/// <reference types="node" />
/**
 * Lists the role rows of one tenant that carry permission overrides, and says
 * which ones a school Principal wrote. Read only: it queries and prints.
 *
 * Until the role-change route was fixed, a Principal could set overrides
 * through it. A change stamps `assignedBy` and `updatedBy` with the caller, so
 * a row is marked `principal` when either of them holds Principal at that
 * school today. The mark is a lead to check, not proof: a later write moves
 * `updatedBy`, and a Principal who has since left the role is not marked.
 *
 * Usage:
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/identity-list-role-overrides.ts \
 *     --tenant <tenantId> --region <region> [--identity-table edforge-identity-basic]
 *
 * The output holds user and school ids. Keep it out of GitHub.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { queryEntity } from './core-iam-reconcile';

export interface RoleRow {
  userId: string;
  schoolId: string;
  role: string;
  roles?: string[];
  isActive?: boolean;
  assignedBy?: string;
  updatedBy?: string;
  updatedAt?: string;
  permissionOverrides?: Array<{ resource: string; action: string; effect: string }>;
}

export interface Listed {
  userId: string;
  schoolId: string;
  role: string;
  isActive: boolean;
  overrides: string[];
  writtenBy: 'principal' | 'other';
  updatedAt: string;
}

export function listOverrides(rows: RoleRow[]): Listed[] {
  const principals = new Set(
    rows
      .filter((r) => r.isActive !== false && [r.role, ...(r.roles ?? [])].includes('Principal'))
      .map((r) => `${r.userId}|${r.schoolId}`),
  );
  return rows
    .filter((r) => r.permissionOverrides?.length)
    .map((r) => ({
      userId: r.userId,
      schoolId: r.schoolId,
      role: r.role,
      isActive: r.isActive !== false,
      overrides: r.permissionOverrides!.map((o) => `${o.effect} ${o.resource}:${o.action}`),
      writtenBy: [r.assignedBy, r.updatedBy].some((by) => by && principals.has(`${by}|${r.schoolId}`))
        ? ('principal' as const)
        : ('other' as const),
      updatedAt: r.updatedAt ?? '',
    }))
    .sort((a, b) => b.writtenBy.localeCompare(a.writtenBy) || a.schoolId.localeCompare(b.schoolId));
}

async function main(argv: string[]): Promise<void> {
  const get = (flag: string) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const tenant = get('--tenant');
  const region = get('--region');
  if (!tenant || !region) throw new Error('--tenant and --region are required');
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const rows = await queryEntity<RoleRow>(doc, get('--identity-table') ?? 'edforge-identity-basic', tenant, 'ROLE_ASSIGNMENT');
  const listed = listOverrides(rows);
  for (const row of listed) console.log(JSON.stringify(row));
  console.log(
    `${rows.length} role rows, ${listed.length} with overrides, ${listed.filter((l) => l.writtenBy === 'principal').length} written by a Principal`,
  );
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
