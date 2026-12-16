/**
 * #1958 slice 3b — records the nightly active-student count the academics
 * reconcile job emits (`ActiveStudentsCounted`). One event is one tenant, so
 * the fan-out is per tenant and a failed write is retried by EventBridge for
 * that tenant alone.
 *
 * The write is idempotent: a replayed or older event never overwrites a newer
 * `asOf`, and the same event twice writes the same row.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import type { EventBridgeEvent } from 'aws-lambda';

export interface ActiveStudentsDetail {
  tenantId: string;
  activeStudents: number;
  asOf: string;
}

/** The design keeps daily snapshots for 400 days: enough for the billing year's peak plus a dispute window. */
export const USAGE_ROW_TTL_DAYS = 400;
const TENANT_ID = /^[A-Za-z0-9-]{8,64}$/;

export function usageRow(detail: ActiveStudentsDetail): Record<string, unknown> {
  if (!detail || typeof detail.tenantId !== 'string' || !TENANT_ID.test(detail.tenantId)) {
    throw new Error('ActiveStudentsCounted: missing or malformed tenantId');
  }
  if (!Number.isInteger(detail.activeStudents) || detail.activeStudents < 0) {
    throw new Error('ActiveStudentsCounted: activeStudents must be a non-negative integer');
  }
  const asOf = new Date(detail.asOf);
  if (typeof detail.asOf !== 'string' || Number.isNaN(asOf.getTime())) {
    throw new Error('ActiveStudentsCounted: asOf must be an ISO timestamp');
  }
  const day = asOf.toISOString().slice(0, 10);
  return {
    pk: detail.tenantId,
    sk: `USAGE#${day}`,
    activeStudents: detail.activeStudents,
    asOf: asOf.toISOString(),
    ttl: Math.floor(asOf.getTime() / 1000) + USAGE_ROW_TTL_DAYS * 86400,
  };
}

export function buildHandler(client: Pick<DynamoDBDocumentClient, 'send'>, tableName: string) {
  return async (event: EventBridgeEvent<'ActiveStudentsCounted', ActiveStudentsDetail>): Promise<void> => {
    const item = usageRow(event.detail);
    try {
      await client.send(new PutCommand({
        TableName: tableName,
        Item: item,
        ConditionExpression: 'attribute_not_exists(pk) OR asOf < :asOf',
        ExpressionAttributeValues: { ':asOf': item.asOf },
      }));
    } catch (e) {
      if ((e as { name?: string }).name === 'ConditionalCheckFailedException') return;
      throw e;
    }
  };
}

export const handler = (event: EventBridgeEvent<'ActiveStudentsCounted', ActiveStudentsDetail>) =>
  buildHandler(DynamoDBDocumentClient.from(new DynamoDBClient({})), process.env.PLATFORM_TABLE_NAME as string)(event);
