/**
 * Cost-redesign C7.2 — deprovisions a BASIC tenant when SBT emits
 * `sbt_aws_offboardingRequest`: every Cognito user in the tenant group, the
 * group, every item of the tenant partition in the three service tables and
 * the tenant alert topic, then `sbt_aws_deprovisionSuccess`.
 *
 * CORE-13.B06 (DATA-09) — and the residue that used to survive it: Cognito
 * users carrying the tenant's `custom:tenantId` outside the group (they could
 * sign in and re-create rows in the deleted partition), the tenant's analytics
 * aggregates and its users' session events, and every object version under
 * `tenants/<tid>/` in the PDF buckets. The analytics landing table is keyed by
 * event id only; its rows expire within 90 days and are not scanned here.
 *
 * Default-deny (D7.4): a tenant with no identity METADATA row, no tenantTag
 * or the `production` tag is refused unless the request carries
 * `confirmProduction: true`, which only scripts/tenant/offboard.ts sets. A
 * refusal emits `sbt_aws_deprovisionFailure`, alerts the operator and
 * returns; unexpected errors are emitted as failures and thrown.
 *
 * #1981 — a school with a METADATA row is also refused until its offboarding
 * export is done and its retention window has passed (a production school
 * must have an offboarding record; an internal one only if it has started
 * one). On success the deletion counts are kept on that record as the
 * school's deletion receipt and sent to the operator.
 */
import type { Context, EventBridgeEvent } from 'aws-lambda';
import {
  CognitoIdentityProviderClient,
  AdminDeleteUserCommand,
  DeleteGroupCommand,
  ListUsersCommand,
  ListUsersInGroupCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { S3Client, DeleteObjectsCommand, ListObjectVersionsCommand } from '@aws-sdk/client-s3';
import { DynamoDBClient, DeleteItemCommand, GetItemCommand, QueryCommand, BatchWriteItemCommand, UpdateItemCommand, type AttributeValue, type QueryCommandInput, type WriteRequest } from '@aws-sdk/client-dynamodb';
import { SNSClient, DeleteTopicCommand, PublishCommand } from '@aws-sdk/client-sns';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import {
  PermanentFailure,
  DEPROVISION_FAILURE_STATUS,
  chunk,
  deprovisionRefusal,
  deprovisionSuccessDetail,
  lifecycleFailureDetail,
  tenantAlertTopicName,
  type OffboardingDetail,
} from './sbt-lifecycle';
import { OFFBOARDING_SK, deletionRefusal, receiptText, type OffboardingRecord } from './offboarding-rules';
import { unmarshall } from '@aws-sdk/util-dynamodb';

const EVENT_BUS_NAME = process.env.EVENT_BUS_NAME ?? '';
const EVENT_SOURCE = process.env.EVENT_SOURCE ?? 'sbt.application.plane';
const SUCCESS_DETAIL_TYPE = process.env.SUCCESS_DETAIL_TYPE ?? 'sbt_aws_deprovisionSuccess';
const FAILURE_DETAIL_TYPE = process.env.FAILURE_DETAIL_TYPE ?? 'sbt_aws_deprovisionFailure';
const TENANT_STACK_NAME = process.env.TENANT_STACK_NAME ?? 'tenant-template-stack-basic';
const IDENTITY_TABLE = process.env.IDENTITY_TABLE_NAME ?? 'edforge-identity-basic';
const ACADEMICS_TABLE = process.env.ACADEMICS_TABLE_NAME ?? 'edforge-academics-basic';
const TABLES = [IDENTITY_TABLE, ACADEMICS_TABLE, process.env.FINANCE_TABLE_NAME ?? 'edforge-finance-basic'];
const PAPER_TABLES = [ACADEMICS_TABLE, TABLES[2]];
const PROVISIONING_ALERT_TOPIC_ARN = process.env.PROVISIONING_ALERT_TOPIC_ARN ?? '';
const TENANT_ALERT_TOPIC_PREFIX = process.env.TENANT_ALERT_TOPIC_PREFIX ?? 'edforge-alerts-tenant-';
const ANALYTICS_TABLE = process.env.ANALYTICS_TABLE_NAME ?? 'edforge-analytics';
const USER_SESSION_EVENTS_TABLE = process.env.USER_SESSION_EVENTS_TABLE_NAME ?? 'edforge-user-session-events';
const PLATFORM_TABLE = process.env.PLATFORM_TABLE_NAME ?? 'edforge-platform-basic';
const TENANT_OBJECT_BUCKETS = (process.env.TENANT_OBJECT_BUCKETS ?? '').split(',').map((b) => b.trim()).filter(Boolean);
/** IEMIS report CSVs (staging + archive) are keyed `tenant=<tid>/…`, not `tenants/<tid>/`. */
const TENANT_REPORT_BUCKETS = (process.env.TENANT_REPORT_BUCKETS ?? '').split(',').map((b) => b.trim()).filter(Boolean);

const cognito = new CognitoIdentityProviderClient({});
const ddb = new DynamoDBClient({});
const sns = new SNSClient({});
const eventBridge = new EventBridgeClient({});
const cloudFormation = new CloudFormationClient({});
const s3 = new S3Client({});

let userPoolIdPromise: Promise<string> | undefined;

export function tenantUserPoolId(): Promise<string> {
  if (!userPoolIdPromise) {
    userPoolIdPromise = (async () => {
      const res = await cloudFormation.send(new DescribeStacksCommand({ StackName: TENANT_STACK_NAME }));
      const id = res.Stacks?.[0]?.Outputs?.find((o) => o.OutputKey === 'TenantUserpoolId')?.OutputValue;
      if (!id) throw new Error(`${TENANT_STACK_NAME} has no TenantUserpoolId output`);
      return id;
    })().catch((err) => {
      userPoolIdPromise = undefined;
      throw err;
    });
  }
  return userPoolIdPromise;
}

function log(level: 'info' | 'warn' | 'error', msg: string, ctx: Record<string, unknown>): void {
  const line = JSON.stringify({ level, msg, ...ctx });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

function errorName(err: unknown): string {
  return (err as { name?: string })?.name ?? '';
}

async function readMetadata(tenantId: string): Promise<{ tenantTag?: string } | undefined> {
  const res = await ddb.send(
    new GetItemCommand({
      TableName: IDENTITY_TABLE,
      Key: { tenantId: { S: tenantId }, entityKey: { S: 'METADATA' } },
      ProjectionExpression: 'tenantTag',
    }),
  );
  if (!res.Item) return undefined;
  return { tenantTag: res.Item.tenantTag?.S };
}

async function readOffboarding(tenantId: string): Promise<OffboardingRecord | undefined> {
  const res = await ddb.send(
    new GetItemCommand({ TableName: PLATFORM_TABLE, Key: { pk: { S: tenantId }, sk: { S: OFFBOARDING_SK } }, ConsistentRead: true }),
  );
  return res.Item ? (unmarshall(res.Item) as OffboardingRecord) : undefined;
}

/** #1981 — the deletion receipt on the offboarding record. A failure here does not undo the deletion; it is logged and alerted. */
async function recordDeletion(record: OffboardingRecord, tenantId: string, usersDeleted: number, itemsDeleted: Record<string, number>): Promise<void> {
  const deletion = { deletedAt: new Date().toISOString(), usersDeleted, itemsDeleted };
  await ddb.send(
    new UpdateItemCommand({
      TableName: PLATFORM_TABLE,
      Key: { pk: { S: tenantId }, sk: { S: OFFBOARDING_SK } },
      UpdateExpression: 'SET #s = :deleted, deletion = :d, updatedAt = :at, #v = #v + :one',
      ExpressionAttributeNames: { '#s': 'state', '#v': 'version' },
      ExpressionAttributeValues: {
        ':deleted': { S: 'deleted' },
        ':d': { M: { deletedAt: { S: deletion.deletedAt }, usersDeleted: { N: String(usersDeleted) }, itemsDeleted: { M: Object.fromEntries(Object.entries(itemsDeleted).map(([k, v]) => [k, { N: String(v) }])) } } },
        ':at': { S: deletion.deletedAt },
        ':one': { N: '1' },
      },
    }),
  );
  await alertOperator(`[EdForge] Deletion receipt: ${record.tenantName ?? tenantId}`, {
    tenantId,
    receipt: receiptText({ ...record, deletion }, tenantId),
    action: 'Send the receipt to the school (scripts/tenant/offboarding.ts receipt prints it again).',
  });
}

/** EMF line (namespace EdForge/Core, no extra IAM) for a group member skipped because it belongs to another tenant. */
export function foreignUserSkippedMetric(at = Date.now()): string {
  return JSON.stringify({
    _aws: {
      Timestamp: at,
      CloudWatchMetrics: [{ Namespace: 'EdForge/Core', Dimensions: [[]], Metrics: [{ Name: 'LifecycleForeignUserSkipped', Unit: 'Count' }] }],
    },
    LifecycleForeignUserSkipped: 1,
  });
}

/**
 * Deletes the tenant group's users, then the group. Members are collected
 * before any delete (deleting while paging can skip members), and a member
 * whose custom:tenantId is not this tenant is never deleted: the pool is
 * shared, and a foreign user in this group is a SEC-04 artefact, not ours to
 * remove. Deleting the group still drops that membership.
 */
async function deleteUsersAndGroup(userPoolId: string, tenantId: string): Promise<{ deleted: number; foreignSkipped: number; subs: string[] }> {
  const members: Array<{ username: string; tenantId?: string; sub?: string }> = [];
  let nextToken: string | undefined;
  do {
    let page;
    try {
      page = await cognito.send(new ListUsersInGroupCommand({ UserPoolId: userPoolId, GroupName: tenantId, NextToken: nextToken }));
    } catch (err) {
      if (errorName(err) === 'ResourceNotFoundException') return { deleted: 0, foreignSkipped: 0, subs: [] };
      throw err;
    }
    for (const user of page.Users ?? []) {
      if (!user.Username) continue;
      const attr = (n: string) => user.Attributes?.find((a) => a.Name === n)?.Value;
      members.push({ username: user.Username, tenantId: attr('custom:tenantId'), sub: attr('sub') });
    }
    nextToken = page.NextToken;
  } while (nextToken);

  let deleted = 0;
  let foreignSkipped = 0;
  const subs: string[] = [];
  for (const member of members) {
    if (member.tenantId !== tenantId) {
      foreignSkipped += 1;
      console.log(foreignUserSkippedMetric());
      log('warn', 'skipped a group member that belongs to another tenant', { tenantId, memberTenant: member.tenantId ?? 'none' });
      continue;
    }
    try {
      await cognito.send(new AdminDeleteUserCommand({ UserPoolId: userPoolId, Username: member.username }));
      deleted += 1;
      if (member.sub) subs.push(member.sub);
    } catch (err) {
      if (errorName(err) !== 'UserNotFoundException') throw err;
    }
  }
  try {
    await cognito.send(new DeleteGroupCommand({ UserPoolId: userPoolId, GroupName: tenantId }));
  } catch (err) {
    if (errorName(err) !== 'ResourceNotFoundException') throw err;
  }
  return { deleted, foreignSkipped, subs };
}

/**
 * CORE-13.B06 — users carrying this tenant's `custom:tenantId` who are not in
 * the group (a partial create, or a user from before the group backfill).
 * ListUsers cannot filter on a custom attribute, so the pool is paged once and
 * the matches are collected before any is deleted.
 */
async function deleteClaimUsers(userPoolId: string, tenantId: string): Promise<{ deleted: number; subs: string[] }> {
  const matches: Array<{ username: string; sub?: string }> = [];
  let token: string | undefined;
  do {
    const page = await cognito.send(new ListUsersCommand({ UserPoolId: userPoolId, AttributesToGet: ['sub', 'custom:tenantId'], PaginationToken: token }));
    for (const user of page.Users ?? []) {
      const attr = (n: string) => user.Attributes?.find((a) => a.Name === n)?.Value;
      if (user.Username && attr('custom:tenantId') === tenantId) matches.push({ username: user.Username, sub: attr('sub') });
    }
    token = page.PaginationToken;
  } while (token);
  let deleted = 0;
  const subs: string[] = [];
  for (const m of matches) {
    try {
      await cognito.send(new AdminDeleteUserCommand({ UserPoolId: userPoolId, Username: m.username }));
      deleted += 1;
      if (m.sub) subs.push(m.sub);
    } catch (err) {
      if (errorName(err) !== 'UserNotFoundException') throw err;
    }
  }
  return { deleted, subs };
}

/** Deletes every item a query returns, 25 at a time, retrying unprocessed keys. A missing table deletes nothing. */
async function deleteQueried(
  query: QueryCommandInput & { TableName: string },
  keyOf: (item: Record<string, AttributeValue>) => Record<string, AttributeValue>,
  visit?: (item: Record<string, AttributeValue>) => void,
): Promise<number> {
  const tableName = query.TableName;
  let deleted = 0;
  let lastKey: Record<string, AttributeValue> | undefined;
  do {
    let page;
    try {
      page = await ddb.send(new QueryCommand({ ...query, ExclusiveStartKey: lastKey }));
    } catch (err) {
      if (errorName(err) === 'ResourceNotFoundException') return deleted;
      throw err;
    }
    for (const item of page.Items ?? []) visit?.(item);
    const keys = (page.Items ?? []).map(keyOf);
    for (const batch of chunk(keys, 25)) {
      let requests: WriteRequest[] = batch.map((Key) => ({ DeleteRequest: { Key } }));
      for (let attempt = 0; requests.length > 0; attempt++) {
        if (attempt > 5) throw new Error(`BatchWriteItem left ${requests.length} unprocessed deletes on ${tableName}`);
        if (attempt > 0) await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
        const res = await ddb.send(new BatchWriteItemCommand({ RequestItems: { [tableName]: requests } }));
        requests = res.UnprocessedItems?.[tableName] ?? [];
      }
      deleted += batch.length;
    }
    lastKey = page.LastEvaluatedKey;
  } while (lastKey);
  return deleted;
}

/** Deletes every item whose partition key is the tenant; `userIds` collects the USER rows' ids on the way. */
function deleteTenantPartition(tableName: string, tenantId: string, userIds?: Set<string>): Promise<number> {
  return deleteQueried(
    {
      TableName: tableName,
      KeyConditionExpression: 'tenantId = :t',
      ExpressionAttributeValues: { ':t': { S: tenantId } },
      ProjectionExpression: 'tenantId, entityKey, entityType, userId',
    },
    (item) => ({ tenantId: item.tenantId, entityKey: item.entityKey }),
    userIds && ((item) => { if (item.entityType?.S === 'USER' && item.userId?.S) userIds.add(item.userId.S); }),
  );
}

const ISSUED_DOCUMENT_ID = /^ISSUED_DOCUMENT#[^#]+#([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * #1858 B4 — deletes the public QR verify row of each paper the school issued,
 * found from its ISSUED_DOCUMENT rows (academics papers, and finance's markers
 * for invoices and receipts). Runs before those partitions are
 * deleted so a retry can still find them. A row that is gone or that names
 * another tenant is left alone.
 */
export async function deleteDocVerifyRows(tenantId: string): Promise<number> {
  let deleted = 0;
  for (const table of PAPER_TABLES) deleted += await deleteDocVerifyRowsListedIn(table, tenantId);
  return deleted;
}

async function deleteDocVerifyRowsListedIn(table: string, tenantId: string): Promise<number> {
  let deleted = 0;
  let lastKey: Record<string, AttributeValue> | undefined;
  do {
    let page;
    try {
      page = await ddb.send(new QueryCommand({
        TableName: table,
        KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
        ExpressionAttributeValues: { ':t': { S: tenantId }, ':p': { S: 'ISSUED_DOCUMENT#' } },
        ProjectionExpression: 'entityKey',
        ExclusiveStartKey: lastKey,
      }));
    } catch (err) {
      if (errorName(err) === 'ResourceNotFoundException') return deleted;
      throw err;
    }
    for (const item of page.Items ?? []) {
      const id = ISSUED_DOCUMENT_ID.exec(item.entityKey?.S ?? '')?.[1];
      if (!id) continue;
      try {
        await ddb.send(new DeleteItemCommand({
          TableName: PLATFORM_TABLE,
          Key: { pk: { S: `DOC_VERIFY#${id}` }, sk: { S: 'DOC' } },
          ConditionExpression: 'tenantId = :t',
          ExpressionAttributeValues: { ':t': { S: tenantId } },
        }));
        deleted++;
      } catch (err) {
        if (errorName(err) !== 'ConditionalCheckFailedException') throw err;
      }
    }
    lastKey = page.LastEvaluatedKey;
  } while (lastKey);
  return deleted;
}

/** CORE-13.B06 — the tenant's analytics aggregates and its users' session events (IP and device included). */
async function deleteAnalytics(tenantId: string, userIds: Iterable<string>): Promise<number> {
  const pk = (item: Record<string, AttributeValue>) => ({ PK: item.PK, SK: item.SK });
  let deleted = await deleteQueried(
    { TableName: ANALYTICS_TABLE, KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': { S: `TENANT#${tenantId}` } }, ProjectionExpression: 'PK, SK' },
    pk,
  );
  for (const userId of userIds) {
    deleted += await deleteQueried(
      {
        TableName: USER_SESSION_EVENTS_TABLE,
        KeyConditionExpression: 'PK = :pk',
        FilterExpression: 'tenantId = :t',
        ExpressionAttributeValues: { ':pk': { S: `USER#${userId}` }, ':t': { S: tenantId } },
        ProjectionExpression: 'PK, SK',
      },
      pk,
    );
  }
  return deleted;
}

/** CORE-13.B06 — every object version and delete marker under the tenant's prefix; a missing bucket deletes nothing. */
async function deleteTenantObjects(bucket: string, prefix: string): Promise<number> {
  let deleted = 0;
  let keyMarker: string | undefined;
  let versionMarker: string | undefined;
  do {
    let page;
    try {
      page = await s3.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: prefix, KeyMarker: keyMarker, VersionIdMarker: versionMarker }));
    } catch (err) {
      if (errorName(err) === 'NoSuchBucket') return deleted;
      throw err;
    }
    const objects = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]
      .filter((v) => v.Key?.startsWith(prefix))
      .map((v) => ({ Key: v.Key!, VersionId: v.VersionId }));
    for (const batch of chunk(objects, 1000)) {
      const res = await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: batch, Quiet: true } }));
      if (res.Errors?.length) throw new Error(`S3 refused ${res.Errors.length} deletes in ${bucket}`);
      deleted += batch.length;
    }
    keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
    versionMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
  } while (keyMarker);
  return deleted;
}

async function deleteAlertTopic(context: Context, tenantId: string): Promise<void> {
  const [, , , region, account] = context.invokedFunctionArn.split(':');
  const arn = `arn:aws:sns:${region}:${account}:${tenantAlertTopicName(TENANT_ALERT_TOPIC_PREFIX, tenantId)}`;
  try {
    await sns.send(new DeleteTopicCommand({ TopicArn: arn }));
  } catch (err) {
    if (errorName(err) !== 'NotFoundException') throw err;
  }
}

async function putLifecycleEvent(detailType: string, detail: Record<string, unknown>): Promise<void> {
  const res = await eventBridge.send(
    new PutEventsCommand({
      Entries: [{ EventBusName: EVENT_BUS_NAME, Source: EVENT_SOURCE, DetailType: detailType, Detail: JSON.stringify(detail) }],
    }),
  );
  if ((res.FailedEntryCount ?? 0) > 0) {
    throw new Error(`PutEvents failed for ${detailType}: ${JSON.stringify(res.Entries?.[0])}`);
  }
}

async function alertOperator(subject: string, body: Record<string, unknown>): Promise<void> {
  if (!PROVISIONING_ALERT_TOPIC_ARN) return;
  await sns.send(
    new PublishCommand({ TopicArn: PROVISIONING_ALERT_TOPIC_ARN, Subject: subject.slice(0, 100), Message: JSON.stringify(body, null, 2) }),
  );
}

export async function handler(event: EventBridgeEvent<string, OffboardingDetail>, context: Context): Promise<void> {
  const detail = event.detail ?? {};
  const tenantRegistrationId = String(detail.tenantRegistrationId ?? '');
  const tenantId = String(detail.tenantId ?? '');
  if (!tenantRegistrationId || !tenantId) {
    throw new Error('offboarding event without tenantRegistrationId and tenantId');
  }
  const ctx = { tenantId, tenantRegistrationId };

  try {
    const tier = String(detail.tier ?? 'BASIC').trim().toUpperCase();
    if (tier !== 'BASIC') {
      throw new PermanentFailure(`V1 deprovisions BASIC tenants only; received tier '${detail.tier ?? ''}'`);
    }
    const metadata = await readMetadata(tenantId);
    const refusal = deprovisionRefusal(metadata, detail.confirmProduction);
    if (refusal) throw new PermanentFailure(refusal);
    const offboarding = metadata ? await readOffboarding(tenantId) : undefined;
    const offboardingRefusal = metadata ? deletionRefusal(offboarding, metadata.tenantTag, new Date()) : null;
    if (offboardingRefusal) throw new PermanentFailure(offboardingRefusal);

    const userPoolId = await tenantUserPoolId();
    const { deleted: groupUsersDeleted, foreignSkipped, subs } = await deleteUsersAndGroup(userPoolId, tenantId);
    const claimUsers = await deleteClaimUsers(userPoolId, tenantId);
    const usersDeleted = groupUsersDeleted + claimUsers.deleted;
    const userIds = new Set([...subs, ...claimUsers.subs]);
    if (foreignSkipped > 0) {
      await alertOperator(`[EdForge] Deprovisioning kept ${foreignSkipped} user(s) of another tenant: ${tenantId}`, {
        ...ctx,
        foreignUsersSkipped: foreignSkipped,
        action: "Those users were in this tenant's group but carry another tenant's custom:tenantId; they were not deleted. Investigate how they joined the group.",
      }).catch((e) => log('error', `could not publish the operator alert: ${(e as Error).message}`, ctx));
    }
    const itemsDeleted: Record<string, number> = {};
    itemsDeleted.docVerify = await deleteDocVerifyRows(tenantId);
    for (const table of TABLES) {
      itemsDeleted[table] = await deleteTenantPartition(table, tenantId, table === IDENTITY_TABLE ? userIds : undefined);
    }
    itemsDeleted.analytics = await deleteAnalytics(tenantId, userIds);
    for (const [i, bucket] of TENANT_OBJECT_BUCKETS.entries()) itemsDeleted[`objects${i}`] = await deleteTenantObjects(bucket, `tenants/${tenantId}/`);
    for (const [i, bucket] of TENANT_REPORT_BUCKETS.entries()) itemsDeleted[`reports${i}`] = await deleteTenantObjects(bucket, `tenant=${tenantId}/`);
    await deleteAlertTopic(context, tenantId);
    if (offboarding) {
      await recordDeletion(offboarding, tenantId, usersDeleted, itemsDeleted).catch((e) =>
        log('error', `could not record the deletion receipt: ${(e as Error).message}`, ctx),
      );
    }
    await putLifecycleEvent(SUCCESS_DETAIL_TYPE, deprovisionSuccessDetail(tenantRegistrationId, tenantId));
    log('info', 'tenant deprovisioned', { ...ctx, tenantTag: metadata?.tenantTag, usersDeleted, claimUsersDeleted: claimUsers.deleted, foreignSkipped, itemsDeleted });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const permanent = err instanceof PermanentFailure;
    await putLifecycleEvent(FAILURE_DETAIL_TYPE, lifecycleFailureDetail(tenantRegistrationId, DEPROVISION_FAILURE_STATUS, message)).catch((e) =>
      log('error', `could not emit ${FAILURE_DETAIL_TYPE}: ${(e as Error).message}`, ctx),
    );
    await alertOperator(`[EdForge] Tenant deprovisioning ${permanent ? 'refused' : 'failed'}: ${tenantId}`, {
      ...ctx,
      reason: message,
      retried: !permanent,
    }).catch((e) => log('error', `could not publish the operator alert: ${(e as Error).message}`, ctx));
    if (permanent) {
      log('error', `tenant deprovisioning refused: ${message}`, ctx);
      return;
    }
    log('error', `tenant deprovisioning failed: ${message}`, ctx);
    throw err;
  }
}
