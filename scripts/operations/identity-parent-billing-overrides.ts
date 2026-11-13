/// <reference types="node" />
/**
 * Parent billing overrides — FIN-1.9's companion check (read-only).
 *
 * FIN-1.9 removes `billing:create` from the default Parent role. Defaults are
 * resolved at request time, so no data migration is needed, but a role
 * assignment can carry a per-assignment permission override that grants it
 * back. This lists every assignment held as Parent (or Student) whose
 * overrides allow billing:create, so each can be reviewed. Expected: none.
 *
 * Usage (read-only — makes NO writes; Queries one tenant's partition):
 *   AWS_PROFILE=<profile> npx ts-node --compiler-options '{"module":"commonjs"}' \
 *     scripts/operations/identity-parent-billing-overrides.ts \
 *     --table edforge-identity-basic --region <region> --tenant <tenantId>
 *
 * Output: CSV on stdout (user and school ids: keep it out of the repository),
 * a count on stderr. Exit 0 none found, 2 found, 1 error.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { matchesPermission } from '../../server/application/microservices/identity/src/common/utils/permission-matcher';

export interface AssignmentRow {
  userId: string;
  schoolId: string;
  role: string;
  roles?: string[];
  isActive?: boolean;
  permissionOverrides?: Array<{ resource: string; action: string; effect: string }>;
}

const FAMILY_ROLES = ['Parent', 'Student'];

/** Active Parent/Student assignments whose overrides allow billing:create (and no deny wins). */
export function parentBillingOverrides(rows: AssignmentRow[]): AssignmentRow[] {
  return rows.filter((row) => {
    if (row.isActive === false) return false;
    const roles = row.roles && row.roles.length > 0 ? row.roles : [row.role];
    if (!roles.some((r) => FAMILY_ROLES.includes(r))) return false;
    const matching = (row.permissionOverrides ?? []).filter((o) =>
      matchesPermission(`${o.resource}:${o.action}`, 'billing', 'create'),
    );
    if (matching.some((o) => o.effect === 'deny')) return false;
    return matching.some((o) => o.effect === 'allow');
  });
}

export function parseArgs(argv: string[]): { table: string; region: string; tenant: string } {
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
  if (!tenant) throw new Error('Missing required arg: --tenant');
  return { table, region, tenant };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }));
  const rows: AssignmentRow[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(
      new QueryCommand({
        TableName: args.table,
        KeyConditionExpression: 'tenantId = :t',
        FilterExpression: 'entityType = :e',
        ExpressionAttributeValues: { ':t': args.tenant, ':e': 'ROLE_ASSIGNMENT' },
        ExclusiveStartKey: startKey,
      }),
    );
    rows.push(...((page.Items ?? []) as AssignmentRow[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);

  const found = parentBillingOverrides(rows);
  console.log('userId,schoolId,roles');
  for (const r of found) console.log([r.userId, r.schoolId, (r.roles ?? [r.role]).join('+')].join(','));
  process.stderr.write(`[parent-billing-overrides] assignments=${rows.length} withBillingCreateOverride=${found.length}\n`);
  return found.length === 0 ? 0 : 2;
}

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((e: unknown) => {
      process.stderr.write(`[parent-billing-overrides] FATAL: ${(e as Error)?.message ?? e}\n`);
      process.exit(1);
    });
}
