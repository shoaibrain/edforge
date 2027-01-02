/**
 * The tenant's active admins as message parties. An admin usually has no staff
 * record, so without one they are addressed by their account; none is made up.
 */
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBClientService } from '../../common/services/dynamodb-client.service';

export type AdminPartiesRead = (tenantId: string) => Promise<string[]>;

/** Reads identity's user rows through a session tagged with the job's tenant: ids only, never names or contacts. */
export function tenantAdminParties(ddb: Pick<DynamoDBClientService, 'getClientForJob'>): AdminPartiesRead {
  return async (tenantId) => {
    const client = await ddb.getClientForJob(tenantId);
    const rows: Array<{ userId?: string; staffId?: string }> = [];
    let start: Record<string, unknown> | undefined;
    do {
      const out = await client.send(new QueryCommand({
        TableName: process.env.IDENTITY_TABLE_NAME || 'edforge-identity-basic',
        KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
        FilterExpression: 'entityType = :e AND globalRole = :r AND #s = :active',
        ProjectionExpression: 'userId, staffId',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':t': tenantId, ':p': 'USER#', ':e': 'USER', ':r': 'TenantAdmin', ':active': 'active' },
        ExclusiveStartKey: start,
      }));
      rows.push(...((out.Items ?? []) as typeof rows));
      start = out.LastEvaluatedKey;
    } while (start);
    return rows.flatMap((u) => (u.staffId ? [`staff:${u.staffId}`] : u.userId ? [`user:${u.userId}`] : []));
  };
}
