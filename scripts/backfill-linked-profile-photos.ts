/**
 * Backfill Script: Reconcile profile photo pointers between bidirectionally linked USER <-> STAFF rows
 *
 * Context (#2842 Phase 1, hardened per independent review):
 * Mirrors a sole complete `(photoKey, photoVersion)` onto an empty linked counterpart inside a
 * conditional `TransactWriteItemsCommand` (`ConditionCheck` on source + `Update` on destination)
 * with version fences and `#version` increment.
 *
 * Usage:
 *   # Dry run on one tenant (required explicit TABLE_NAME & AWS_REGION):
 *   TABLE_NAME=edforge-identity-basic AWS_REGION=ap-south-1 TENANT_ID=<uuid> \
 *     npx tsx scripts/backfill-linked-profile-photos.ts
 *
 *   # Apply on one tenant:
 *   DRY_RUN=false TABLE_NAME=edforge-identity-basic AWS_REGION=ap-south-1 TENANT_ID=<uuid> \
 *     npx tsx scripts/backfill-linked-profile-photos.ts
 *
 *   # Apply across all tenants (must be opted in explicitly):
 *   DRY_RUN=false ALL_TENANTS=true TABLE_NAME=edforge-identity-basic AWS_REGION=ap-south-1 \
 *     npx tsx scripts/backfill-linked-profile-photos.ts
 */

import {
  DynamoDBClient,
  GetItemCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteItemsCommand,
} from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';

export interface IdentityPhotoRow {
  tenantId: string;
  entityKey: string;
  entityType: 'USER' | 'STAFF';
  userId?: string;
  staffId?: string;
  employmentStatus?: string;
  archivedAt?: string;
  photoKey?: string;
  photoVersion?: string;
  version?: number;
}

export type PairClassification =
  | { kind: 'mirror_to_staff'; user: IdentityPhotoRow; staff: IdentityPhotoRow }
  | { kind: 'mirror_to_user'; user: IdentityPhotoRow; staff: IdentityPhotoRow }
  | { kind: 'identical_in_sync' }
  | { kind: 'both_empty' }
  | { kind: 'partial_pointer' }
  | { kind: 'divergent_pointers' }
  | { kind: 'broken_link' }
  | { kind: 'ineligible_staff' }
  | { kind: 'invalid_photo_key' };

export interface BackfillSummary {
  scanned: number;
  mirroredToStaff: number;
  mirroredToUser: number;
  identicalInSync: number;
  bothEmpty: number;
  partialPointer: number;
  divergentPointers: number;
  brokenLink: number;
  ineligibleStaff: number;
  invalidPhotoKey: number;
  staffOnlyBrokenLinks: number;
  concurrentConflict: number;
  errors: number;
}

export function isValidTenantPhotoKey(tenantId: string, key: string | undefined): boolean {
  if (!key) return false;
  return (
    key.startsWith(`tenants/${tenantId}/media/photos/`) ||
    key.startsWith(`tenants/${tenantId}/users/`) ||
    key.startsWith(`tenants/${tenantId}/staff/`)
  );
}

export function isEligibleStaff(staff: IdentityPhotoRow): boolean {
  return staff.employmentStatus === 'active' && !staff.archivedAt;
}

/**
 * Single classifier shared by dry-run and apply (#2842 review #3, #4, #6).
 */
export function classifyLinkedPair(
  user: IdentityPhotoRow,
  staff: IdentityPhotoRow | null,
): PairClassification {
  if (!user.userId || !user.staffId || !staff || staff.userId !== user.userId) {
    return { kind: 'broken_link' };
  }

  const userHasKey = Boolean(user.photoKey);
  const userHasVer = Boolean(user.photoVersion);
  const staffHasKey = Boolean(staff.photoKey);
  const staffHasVer = Boolean(staff.photoVersion);

  // Partial pointers on either side must never be overwritten or reported as in-sync.
  if (userHasKey !== userHasVer || staffHasKey !== staffHasVer) {
    return { kind: 'partial_pointer' };
  }

  const userComplete = userHasKey && userHasVer;
  const staffComplete = staffHasKey && staffHasVer;

  if (!userComplete && !staffComplete) return { kind: 'both_empty' };

  if (userComplete && staffComplete) {
    if (user.photoKey === staff.photoKey && user.photoVersion === staff.photoVersion) {
      return { kind: 'identical_in_sync' };
    }
    return { kind: 'divergent_pointers' };
  }

  if (userComplete && !staffComplete) {
    if (!isValidTenantPhotoKey(user.tenantId, user.photoKey)) return { kind: 'invalid_photo_key' };
    if (!isEligibleStaff(staff)) return { kind: 'ineligible_staff' };
    return { kind: 'mirror_to_staff', user, staff };
  }

  // staffComplete && !userComplete
  if (!isValidTenantPhotoKey(staff.tenantId, staff.photoKey)) return { kind: 'invalid_photo_key' };
  if (!isEligibleStaff(staff)) return { kind: 'ineligible_staff' };
  return { kind: 'mirror_to_user', user, staff };
}

function versionFence(
  version: number | undefined,
  suffix: string,
): { expr: string; names: Record<string, string>; values: Record<string, unknown> } {
  if (typeof version === 'number') {
    return {
      expr: `#ver_${suffix} = :ver_${suffix}`,
      names: { [`#ver_${suffix}`]: 'version' },
      values: { [`:ver_${suffix}`]: version },
    };
  }
  return {
    expr: `attribute_not_exists(#ver_${suffix})`,
    names: { [`#ver_${suffix}`]: 'version' },
    values: {},
  };
}

const TRANSIENT_NAMES = new Set([
  'ProvisionedThroughputExceededException',
  'ThrottlingException',
  'TransactionInProgressException',
  'RequestLimitExceeded',
]);

const TRANSIENT_CANCEL_REASONS = new Set([
  'ProvisionedThroughputExceeded',
  'ThrottlingError',
  'TransactionConflict',
]);

export function isTransientBackfillError(err: unknown): boolean {
  const e = err as {
    name?: string;
    CancellationReasons?: Array<{ Code?: string }>;
  };
  if (e?.name && TRANSIENT_NAMES.has(e.name)) return true;
  if (e?.name === 'TransactionCanceledException' && Array.isArray(e.CancellationReasons)) {
    const nonNone = e.CancellationReasons.map((r) => r.Code).filter((c) => c && c !== 'None');
    return nonNone.length > 0 && nonNone.every((c) => TRANSIENT_CANCEL_REASONS.has(c!));
  }
  return false;
}

export function isConditionalBackfillConflict(err: unknown): boolean {
  const e = err as {
    name?: string;
    CancellationReasons?: Array<{ Code?: string }>;
  };
  if (e?.name === 'ConditionalCheckFailedException') return true;
  if (e?.name === 'TransactionCanceledException') {
    if (!Array.isArray(e.CancellationReasons)) return false;
    return e.CancellationReasons.some((r) => r.Code === 'ConditionalCheckFailed');
  }
  return false;
}

async function withBackoff<T>(op: () => Promise<T>, maxRetries = 4, baseDelayMs = 100): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await op();
    } catch (err: unknown) {
      if (!isTransientBackfillError(err) || attempt >= maxRetries) throw err;
      const delayMs = baseDelayMs > 0 ? baseDelayMs * 2 ** attempt + Math.floor(Math.random() * 50) : 0;
      attempt++;
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

export async function runBackfill(options: {
  client: DynamoDBClient;
  tableName: string;
  tenantId?: string;
  allTenants: boolean;
  dryRun: boolean;
  paceMs?: number;
  retryBaseDelayMs?: number;
}): Promise<BackfillSummary> {
  const { client, tableName, tenantId, allTenants, dryRun, paceMs = 0, retryBaseDelayMs = 100 } = options;

  if (!tableName) throw new Error('TABLE_NAME is required');
  if (!dryRun && !tenantId && !allTenants) {
    throw new Error('Apply mode requires TENANT_ID=<uuid> or explicit ALL_TENANTS=true');
  }

  const summary: BackfillSummary = {
    scanned: 0,
    mirroredToStaff: 0,
    mirroredToUser: 0,
    identicalInSync: 0,
    bothEmpty: 0,
    partialPointer: 0,
    divergentPointers: 0,
    brokenLink: 0,
    ineligibleStaff: 0,
    invalidPhotoKey: 0,
    staffOnlyBrokenLinks: 0,
    concurrentConflict: 0,
    errors: 0,
  };

  async function getRow(tid: string, entityKey: string): Promise<IdentityPhotoRow | null> {
    const out = await withBackoff(
      () =>
        client.send(
          new GetItemCommand({
            TableName: tableName,
            Key: marshall({ tenantId: tid, entityKey }),
            ConsistentRead: true,
          }),
        ),
      4,
      retryBaseDelayMs,
    );
    return out.Item ? (unmarshall(out.Item) as IdentityPhotoRow) : null;
  }

  async function commitMirror(
    direction: 'mirror_to_staff' | 'mirror_to_user',
    source: IdentityPhotoRow,
    dest: IdentityPhotoRow,
  ): Promise<'updated' | 'conflict'> {
    if (dryRun) {
      console.log(`  DRY RUN: ${direction} photoVersion=${source.photoVersion} (${source.entityKey} -> ${dest.entityKey})`);
      return 'updated';
    }

    const srcLinkField = source.entityType === 'USER' ? 'staffId' : 'userId';
    const srcLinkVal = source.entityType === 'USER' ? dest.staffId : dest.userId;
    const dstLinkField = dest.entityType === 'USER' ? 'staffId' : 'userId';
    const dstLinkVal = dest.entityType === 'USER' ? source.staffId : source.userId;

    const srcVer = versionFence(source.version, 's');
    const dstVer = versionFence(dest.version, 'd');

    const srcIsStaff = source.entityType === 'STAFF';
    const dstIsStaff = dest.entityType === 'STAFF';
    const srcEligibility = srcIsStaff ? ' AND employmentStatus = :active AND attribute_not_exists(archivedAt)' : '';
    const dstEligibility = dstIsStaff ? ' AND employmentStatus = :active AND attribute_not_exists(archivedAt)' : '';

    try {
      await withBackoff(
        () =>
          client.send(
            new TransactWriteItemsCommand({
              TransactItems: [
                {
                  ConditionCheck: {
                    TableName: tableName,
                    Key: marshall({ tenantId: source.tenantId, entityKey: source.entityKey }),
                    ConditionExpression: `attribute_exists(entityKey) AND #srcLink = :srcLinkVal AND photoKey = :photoKey AND photoVersion = :photoVersion AND ${srcVer.expr}${srcEligibility}`,
                    ExpressionAttributeNames: { '#srcLink': srcLinkField, ...srcVer.names },
                    ExpressionAttributeValues: marshall({
                      ':srcLinkVal': srcLinkVal,
                      ':photoKey': source.photoKey,
                      ':photoVersion': source.photoVersion,
                      ...(srcIsStaff ? { ':active': 'active' } : {}),
                      ...srcVer.values,
                    }),
                  },
                },
                {
                  Update: {
                    TableName: tableName,
                    Key: marshall({ tenantId: dest.tenantId, entityKey: dest.entityKey }),
                    UpdateExpression:
                      'SET photoKey = :photoKey, photoVersion = :photoVersion, updatedAt = :now, updatedBy = :by, #ver_d = if_not_exists(#ver_d, :zero) + :one',
                    ConditionExpression: `attribute_exists(entityKey) AND #dstLink = :dstLinkVal AND attribute_not_exists(photoKey) AND attribute_not_exists(photoVersion) AND ${dstVer.expr}${dstEligibility}`,
                    ExpressionAttributeNames: { '#dstLink': dstLinkField, ...dstVer.names },
                    ExpressionAttributeValues: marshall({
                      ':photoKey': source.photoKey,
                      ':photoVersion': source.photoVersion,
                      ':now': new Date().toISOString(),
                      ':by': 'backfill:linked-profile-photos',
                      ':zero': 0,
                      ':one': 1,
                      ':dstLinkVal': dstLinkVal,
                      ...(dstIsStaff ? { ':active': 'active' } : {}),
                      ...dstVer.values,
                    }),
                  },
                },
              ],
            }),
          ),
        4,
        retryBaseDelayMs,
      );
      console.log(`  Updated ${dest.entityKey} (${direction}) photoVersion=${source.photoVersion}`);
      return 'updated';
    } catch (err: unknown) {
      if (isConditionalBackfillConflict(err)) {
        return 'conflict';
      }
      throw err;
    }
  }

  async function* iterateByType(entityType: 'USER' | 'STAFF', prefix: string, requiredAttr: string) {
    let lastKey: Record<string, unknown> | undefined;
    do {
      const res = await withBackoff(() =>
        tenantId
          ? client.send(
              new QueryCommand({
                TableName: tableName,
                KeyConditionExpression: 'tenantId = :tid AND begins_with(entityKey, :prefix)',
                FilterExpression: `entityType = :type AND attribute_exists(${requiredAttr})`,
                ExpressionAttributeValues: marshall({ ':tid': tenantId, ':prefix': prefix, ':type': entityType }),
                ExclusiveStartKey: lastKey ? marshall(lastKey) : undefined,
              }),
            )
          : client.send(
              new ScanCommand({
                TableName: tableName,
                FilterExpression: `entityType = :type AND attribute_exists(${requiredAttr})`,
                ExpressionAttributeValues: marshall({ ':type': entityType }),
                ExclusiveStartKey: lastKey ? marshall(lastKey) : undefined,
              }),
            ),
      );
      for (const item of res.Items ?? []) yield unmarshall(item) as IdentityPhotoRow;
      lastKey = res.LastEvaluatedKey ? unmarshall(res.LastEvaluatedKey) : undefined;
      if (paceMs > 0 && lastKey) await new Promise((r) => setTimeout(r, paceMs));
    } while (lastKey);
  }

  for await (const user of iterateByType('USER', 'USER#', 'staffId')) {
    summary.scanned++;
    try {
      const staff = user.staffId ? await getRow(user.tenantId, `STAFF#${user.staffId}`) : null;
      const classification = classifyLinkedPair(user, staff);

      switch (classification.kind) {
        case 'mirror_to_staff': {
          const outcome = await commitMirror('mirror_to_staff', classification.user, classification.staff);
          if (outcome === 'updated') summary.mirroredToStaff++;
          else summary.concurrentConflict++;
          break;
        }
        case 'mirror_to_user': {
          const outcome = await commitMirror('mirror_to_user', classification.staff, classification.user);
          if (outcome === 'updated') summary.mirroredToUser++;
          else summary.concurrentConflict++;
          break;
        }
        case 'identical_in_sync':
          summary.identicalInSync++;
          break;
        case 'both_empty':
          summary.bothEmpty++;
          break;
        case 'partial_pointer':
          summary.partialPointer++;
          break;
        case 'divergent_pointers':
          summary.divergentPointers++;
          break;
        case 'broken_link':
          summary.brokenLink++;
          break;
        case 'ineligible_staff':
          summary.ineligibleStaff++;
          break;
        case 'invalid_photo_key':
          summary.invalidPhotoKey++;
          break;
      }
    } catch (err) {
      console.error(`  ERROR processing ${user.entityKey}:`, (err as Error).name);
      summary.errors++;
    }
  }

  // Audit STAFF rows with userId whose USER lacks the reciprocal link.
  for await (const staff of iterateByType('STAFF', 'STAFF#', 'userId')) {
    try {
      const user = staff.userId ? await getRow(staff.tenantId, `USER#${staff.userId}`) : null;
      if (!user || user.staffId !== staff.staffId) summary.staffOnlyBrokenLinks++;
    } catch {
      summary.errors++;
    }
  }

  return summary;
}

async function main() {
  const tableName = process.env.TABLE_NAME?.trim() ?? '';
  const region = process.env.AWS_REGION?.trim() ?? '';
  const tenantId = process.env.TENANT_ID?.trim() || undefined;
  const allTenants = process.env.ALL_TENANTS === 'true';
  const dryRun = process.env.DRY_RUN !== 'false';

  if (!tableName || !region) {
    console.error('ERROR: TABLE_NAME and AWS_REGION must be set explicitly.');
    process.exit(2);
  }

  console.log('\n=== Backfill linked USER <-> STAFF profile photos (#2842) ===');
  console.log(`Table:       ${tableName}`);
  console.log(`Region:      ${region}`);
  console.log(`Tenant:      ${tenantId ?? '(all — ALL_TENANTS=' + allTenants + ')'}`);
  console.log(`Dry Run:     ${dryRun}\n`);

  const client = new DynamoDBClient({ region });
  const summary = await runBackfill({ client, tableName, tenantId, allTenants, dryRun });

  console.log('\n=== Summary ===');
  console.log(JSON.stringify(summary, null, 2));
  if (summary.errors > 0) process.exit(1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
