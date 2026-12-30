/**
 * Backfill Script: Mirror profile photo pointers between bidirectionally linked USER ↔ STAFF rows
 *
 * Context (#2842 Phase 1):
 * Before atomic USER ↔ STAFF photo syncing in ProfilePhotoService, profile photos uploaded
 * in Settings were written only to `USER#{userId}` (or only to `STAFF#{staffId}` when uploaded
 * by an admin on a staff record). This one-time idempotent migration copies `(photoKey, photoVersion)`
 * to whichever side is missing it, whenever both rows exist and agree on the link
 * (`USER.staffId === staffId` and `STAFF.userId === userId`).
 *
 * Usage:
 *   # Dry run (default — writes nothing):
 *   TABLE_NAME=edforge-identity-basic npx tsx scripts/backfill-linked-profile-photos.ts
 *
 *   # Single tenant dry run:
 *   TABLE_NAME=edforge-identity-basic TENANT_ID=<uuid> npx tsx scripts/backfill-linked-profile-photos.ts
 *
 *   # Apply writes:
 *   DRY_RUN=false TABLE_NAME=edforge-identity-basic npx tsx scripts/backfill-linked-profile-photos.ts
 *
 * Safety:
 *   - Dry-run by default (`DRY_RUN !== 'false'`).
 *   - Idempotent: rows that already have `photoKey` are skipped; writes are guarded with
 *     `attribute_exists(entityKey) AND attribute_not_exists(photoKey)` so concurrent uploads
 *     are never clobbered.
 *   - Read-only S3 impact: no S3 objects are copied or moved; both records point to the
 *     existing S3 object key, authorized independently at each persona endpoint.
 */

import { DynamoDBClient, GetItemCommand, QueryCommand, ScanCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';

const TABLE_NAME = process.env.TABLE_NAME || 'edforge-identity-basic';
const REGION = process.env.AWS_REGION || 'ap-south-1';
const TENANT_ID = process.env.TENANT_ID?.trim() || undefined;
const DRY_RUN = process.env.DRY_RUN !== 'false';

const client = new DynamoDBClient({ region: REGION });

interface IdentityPhotoRow {
  tenantId: string;
  entityKey: string;
  entityType: 'USER' | 'STAFF';
  userId?: string;
  staffId?: string;
  photoKey?: string;
  photoVersion?: string;
}

async function getRow(tenantId: string, entityKey: string): Promise<IdentityPhotoRow | null> {
  const out = await client.send(new GetItemCommand({
    TableName: TABLE_NAME,
    Key: marshall({ tenantId, entityKey }),
  }));
  return out.Item ? (unmarshall(out.Item) as IdentityPhotoRow) : null;
}

async function mirrorPhoto(
  target: IdentityPhotoRow,
  source: Required<Pick<IdentityPhotoRow, 'photoKey' | 'photoVersion'>>,
): Promise<'updated' | 'skipped'> {
  if (DRY_RUN) {
    console.log(`  DRY RUN: would mirror photoVersion=${source.photoVersion} onto ${target.entityKey}`);
    return 'updated';
  }
  try {
    await client.send(new UpdateItemCommand({
      TableName: TABLE_NAME,
      Key: marshall({ tenantId: target.tenantId, entityKey: target.entityKey }),
      UpdateExpression: 'SET photoKey = :photoKey, photoVersion = :photoVersion, updatedAt = :now, updatedBy = :by',
      ConditionExpression: 'attribute_exists(entityKey) AND attribute_not_exists(photoKey)',
      ExpressionAttributeValues: marshall({
        ':photoKey': source.photoKey,
        ':photoVersion': source.photoVersion,
        ':now': new Date().toISOString(),
        ':by': 'backfill:linked-profile-photos',
      }),
    }));
    console.log(`  Updated ${target.entityKey} with photoVersion=${source.photoVersion}`);
    return 'updated';
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
      return 'skipped';
    }
    throw err;
  }
}

async function* iterateUsers(): AsyncGenerator<IdentityPhotoRow> {
  let lastKey: Record<string, unknown> | undefined;
  do {
    if (TENANT_ID) {
      const res = await client.send(new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: 'tenantId = :tid AND begins_with(entityKey, :prefix)',
        FilterExpression: 'entityType = :type AND attribute_exists(staffId)',
        ExpressionAttributeValues: marshall({ ':tid': TENANT_ID, ':prefix': 'USER#', ':type': 'USER' }),
        ExclusiveStartKey: lastKey ? marshall(lastKey) : undefined,
      }));
      for (const item of res.Items ?? []) yield unmarshall(item) as IdentityPhotoRow;
      lastKey = res.LastEvaluatedKey ? unmarshall(res.LastEvaluatedKey) : undefined;
    } else {
      const res = await client.send(new ScanCommand({
        TableName: TABLE_NAME,
        FilterExpression: 'entityType = :type AND attribute_exists(staffId)',
        ExpressionAttributeValues: marshall({ ':type': 'USER' }),
        ExclusiveStartKey: lastKey ? marshall(lastKey) : undefined,
      }));
      for (const item of res.Items ?? []) yield unmarshall(item) as IdentityPhotoRow;
      lastKey = res.LastEvaluatedKey ? unmarshall(res.LastEvaluatedKey) : undefined;
    }
  } while (lastKey);
}

async function main() {
  console.log('\n=== Backfill linked USER <-> STAFF profile photos (#2842) ===');
  console.log(`Table:   ${TABLE_NAME}`);
  console.log(`Region:  ${REGION}`);
  console.log(`Tenant:  ${TENANT_ID ?? '(all)'}`);
  console.log(`Dry Run: ${DRY_RUN}\n`);

  let scanned = 0;
  let mirroredToStaff = 0;
  let mirroredToUser = 0;
  let skippedInSync = 0;
  let skippedBrokenLink = 0;
  let errors = 0;

  for await (const user of iterateUsers()) {
    scanned++;
    if (!user.userId || !user.staffId) {
      skippedBrokenLink++;
      continue;
    }
    try {
      const staff = await getRow(user.tenantId, `STAFF#${user.staffId}`);
      if (!staff || staff.userId !== user.userId) {
        skippedBrokenLink++;
        continue;
      }

      const userHasPhoto = Boolean(user.photoKey && user.photoVersion);
      const staffHasPhoto = Boolean(staff.photoKey && staff.photoVersion);

      if (userHasPhoto && !staffHasPhoto) {
        const res = await mirrorPhoto(staff, { photoKey: user.photoKey!, photoVersion: user.photoVersion! });
        if (res === 'updated') mirroredToStaff++;
        else skippedInSync++;
      } else if (staffHasPhoto && !userHasPhoto) {
        const res = await mirrorPhoto(user, { photoKey: staff.photoKey!, photoVersion: staff.photoVersion! });
        if (res === 'updated') mirroredToUser++;
        else skippedInSync++;
      } else {
        skippedInSync++;
      }
    } catch (err) {
      console.error(`  ERROR processing linked pair USER#${user.userId} <-> STAFF#${user.staffId}:`, err);
      errors++;
    }
  }

  console.log('\n=== Summary ===');
  console.log(`Linked users scanned:     ${scanned}`);
  console.log(`Mirrored USER -> STAFF:   ${mirroredToStaff}`);
  console.log(`Mirrored STAFF -> USER:   ${mirroredToUser}`);
  console.log(`Skipped (already in sync):${skippedInSync}`);
  console.log(`Skipped (broken link):    ${skippedBrokenLink}`);
  console.log(`Errors:                   ${errors}\n`);

  if (errors > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
