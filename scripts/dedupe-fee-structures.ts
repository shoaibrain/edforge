/**
 * One-shot data heal — deactivate exact copies of active fee structures.
 *
 * Smoke scripts re-created the same fees on every run, so a school's catalog
 * holds "Annual Tuition Fee" several times over and the invoice page lists
 * every copy. Fee-structure create now refuses a copy (409
 * FEE_STRUCTURE_DUPLICATE); this clears the copies already stored.
 *
 * Two active fee structures are copies when they share school, academic year,
 * name (case and spacing ignored), fee type, amount, frequency and grade set —
 * `feeStructureIdentityKey`, the same key create uses. In each group the
 * OLDEST (earliest createdAt) is kept; every other copy is set
 * `isActive = false` (soft: invoices that billed a copy keep their lines, and
 * nothing is deleted).
 *
 * Caveat: the same-period duplicate guard matches invoices by fee structure
 * id. A period already billed with a deactivated copy is not recognised when
 * billed again with the kept fee, so do not re-bill a period on the strength
 * of this script — the billable-fees read reports per copy.
 *
 * Usage:
 *   Dry run (default — writes nothing, prints the groups):
 *     TENANT_ID=<id> npx tsx scripts/dedupe-fee-structures.ts
 *   One school only:
 *     TENANT_ID=<id> SCHOOL_ID=<id> npx tsx scripts/dedupe-fee-structures.ts
 *   Apply:
 *     TENANT_ID=<id> npx tsx scripts/dedupe-fee-structures.ts --apply
 *
 *   Env: AWS creds via your shell/profile; AWS_REGION (default ap-south-1);
 *        FINANCE_TABLE (default edforge-finance-basic).
 *
 * Per the deploy-evidence convention, tee raw output to a private/local path
 * such as ${EDFORGE_DEPLOY_LOG_DIR:-/tmp/edforge-deploys}, never the repo.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { feeStructureIdentityKey } from '../server/application/microservices/finance/src/fee-structures/fee-structure-identity';

const REGION = process.env.AWS_REGION ?? 'ap-south-1';
const TABLE = process.env.FINANCE_TABLE ?? 'edforge-finance-basic';
const TENANT_ID = process.env.TENANT_ID;
const SCHOOL_ID = process.env.SCHOOL_ID;
const APPLY = process.argv.includes('--apply');

interface FeeRow {
  tenantId: string;
  entityKey: string;
  feeStructureId: string;
  schoolId: string;
  academicYear: string;
  name: string;
  feeType: string;
  amount: number;
  frequency: string;
  gradeLevels?: string[];
  isActive: boolean;
  createdAt?: string;
}

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));

async function activeFees(tenantId: string): Promise<FeeRow[]> {
  const rows: FeeRow[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const res = await doc.send(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
        FilterExpression: 'isActive = :true',
        ExpressionAttributeValues: {
          ':t': tenantId,
          ':p': SCHOOL_ID ? `FEE_STRUCTURE#${SCHOOL_ID}#` : 'FEE_STRUCTURE#',
          ':true': true,
        },
        ExclusiveStartKey,
      }),
    );
    rows.push(...((res.Items ?? []) as FeeRow[]));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return rows;
}

/** Oldest first; ties broken by id so a rerun keeps the same row. */
function byAge(a: FeeRow, b: FeeRow): number {
  return (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.feeStructureId.localeCompare(b.feeStructureId);
}

async function deactivate(row: FeeRow, keptId: string): Promise<void> {
  const now = new Date().toISOString();
  await doc.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { tenantId: row.tenantId, entityKey: row.entityKey },
      UpdateExpression:
        'SET isActive = :false, updatedAt = :now, updatedBy = :by, duplicateOfFeeStructureId = :kept',
      ConditionExpression: 'isActive = :true',
      ExpressionAttributeValues: {
        ':false': false,
        ':true': true,
        ':now': now,
        ':by': 'dedupe-fee-structures',
        ':kept': keptId,
      },
    }),
  );
}

async function main(): Promise<void> {
  if (!TENANT_ID) {
    console.error('TENANT_ID is required');
    process.exit(1);
  }
  console.log(`dedupe-fee-structures ${APPLY ? 'APPLY' : 'DRY RUN'} table=${TABLE} school=${SCHOOL_ID ?? 'all'}`);

  const groups = new Map<string, FeeRow[]>();
  for (const row of await activeFees(TENANT_ID)) {
    const key = feeStructureIdentityKey(row);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }

  let copies = 0;
  for (const rows of groups.values()) {
    if (rows.length < 2) continue;
    const [kept, ...extra] = [...rows].sort(byAge);
    copies += extra.length;
    console.log(
      `\n"${kept.name}" ${kept.feeType} ${kept.amount} ${kept.frequency} ` +
        `year=${kept.academicYear} school=${kept.schoolId} grades=[${(kept.gradeLevels ?? []).join(',')}]`,
    );
    console.log(`  keep       ${kept.feeStructureId} (created ${kept.createdAt ?? '?'})`);
    for (const row of extra) {
      console.log(`  deactivate ${row.feeStructureId} (created ${row.createdAt ?? '?'})`);
      if (APPLY) await deactivate(row, kept.feeStructureId);
    }
  }

  console.log(
    `\n${copies} cop${copies === 1 ? 'y' : 'ies'} ${APPLY ? 'deactivated' : 'would be deactivated'}` +
      (APPLY ? '' : ' — rerun with --apply to write'),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
