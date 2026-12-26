import { randomUUID } from 'node:crypto';
import { UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

/**
 * Changes a date's mark, as `DynamoDBClientService` does before every write of a
 * school-day row. A script that writes those rows itself calls this first, so a
 * stored day sheet is rebuilt.
 */
export async function markAttendanceDay(doc: Pick<DynamoDBDocumentClient, 'send'>, table: string, tenantId: string, date: string): Promise<void> {
  await doc.send(new UpdateCommand({
    TableName: table,
    Key: { tenantId, entityKey: `ATTDAYMARK#${date}` },
    UpdateExpression: 'ADD seq :one SET markToken = :token, changedAt = :now, entityType = :type',
    ExpressionAttributeValues: { ':one': 1, ':token': randomUUID(), ':now': new Date().toISOString(), ':type': 'ATTENDANCE_DAY_MARK' },
  }));
}
