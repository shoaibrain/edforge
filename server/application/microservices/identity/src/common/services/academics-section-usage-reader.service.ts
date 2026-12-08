import { Injectable } from '@nestjs/common';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, type QueryCommandInput } from '@aws-sdk/lib-dynamodb';

// A school's sections share one GSI1 partition with its gradebook and
// classwork rows; past this many 1 MB pages the count is unknown.
const PAGE_BUDGET = 25;

interface SectionTimetable {
  classPeriodId?: string;
  meetings?: Array<{ classPeriodId?: string }>;
  meetingHistory?: Array<{ classPeriodId?: string; meetings?: Array<{ classPeriodId?: string }>; endDate?: string }>;
  isActive?: boolean;
  status?: string;
}

/**
 * Reads the academics table, through the identity function role, for live
 * sections whose timetable uses a ClassPeriod: GSI1 `TENANT#<t>#SCHOOL#<s>`
 * / `SECTION#…`. The grant is Query on GSI1/GSI2 only
 * (`TenantTemplateStack.applyServicePrincipalGrants`), the same one the
 * grading-period delete check uses.
 */
@Injectable()
export class AcademicsSectionUsageReaderService {
  private readonly ddb: DynamoDBDocumentClient;
  private readonly table: string;

  constructor() {
    this.ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.AWS_REGION, maxAttempts: 3 }));
    this.table = process.env.ACADEMICS_TABLE_NAME || 'edforge-academics-basic';
  }

  /**
   * Live (not soft-deleted, not closed) sections that meet in `classPeriodId`
   * now, or did in a timetable that ends on or after `today`. Null when the
   * scan ran out of budget before it finished.
   */
  async sectionsUsingClassPeriod(tenantId: string, schoolId: string, classPeriodId: string, today: string): Promise<number | null> {
    let startKey: QueryCommandInput['ExclusiveStartKey'];
    let count = 0;
    for (let page = 0; page < PAGE_BUDGET; page++) {
      const out = await this.ddb.send(
        new QueryCommand({
          TableName: this.table,
          IndexName: 'GSI1',
          KeyConditionExpression: 'gsi1pk = :pk AND begins_with(gsi1sk, :section)',
          FilterExpression: 'tenantId = :t AND entityType = :type',
          ProjectionExpression: 'classPeriodId, meetings, meetingHistory, isActive, #status',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':pk': `TENANT#${tenantId}#SCHOOL#${schoolId}`,
            ':section': 'SECTION#',
            ':t': tenantId,
            ':type': 'SECTION',
          },
          ExclusiveStartKey: startKey,
        }),
      );
      for (const item of out.Items ?? []) {
        if (usesClassPeriod(item as SectionTimetable, classPeriodId, today)) count += 1;
      }
      startKey = out.LastEvaluatedKey;
      if (!startKey) return count;
    }
    return null;
  }
}

export function usesClassPeriod(section: SectionTimetable, classPeriodId: string, today: string): boolean {
  if (section.isActive === false || section.status === 'closed') return false;
  const inTimetable = (t: { classPeriodId?: string; meetings?: Array<{ classPeriodId?: string }> }) =>
    t.classPeriodId === classPeriodId || (t.meetings ?? []).some((m) => m.classPeriodId === classPeriodId);
  if (inTimetable(section)) return true;
  return (section.meetingHistory ?? []).some((h) => (h.endDate ?? '') >= today && inTimetable(h));
}
