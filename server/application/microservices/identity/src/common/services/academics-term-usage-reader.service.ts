import { Injectable } from '@nestjs/common';
import { DynamoDBClient, QueryCommand, type QueryCommandInput } from '@aws-sdk/client-dynamodb';

export interface TermUsage {
  exams: boolean;
  grades: boolean;
  /** False when the gradebook scan hit its page budget before it found a match or the end. */
  verified: boolean;
}

// A school's gradebook rows share one GSI1 partition; 25 pages of 1 MB
// covers far more rows than a school holds, and a refusal past it is safe.
const GRADE_PAGE_BUDGET = 25;
const ATTENDANCE_DATE_BATCH = 10;

/**
 * Reads the academics table, through the identity function role, for rows that
 * refer to a grading period: exams (GSI2 `term#<termId>`) and gradebook rows
 * (GSI1 `TENANT#<t>#SCHOOL#<s>` / `GRADE#…`), and attendance rows by date
 * (GSI3 `TENANT#<t>#SCHOOL#<s>#DATE#<d>`). The grant is Query on those three
 * indexes only (`TenantTemplateStack.applyServicePrincipalGrants`).
 */
@Injectable()
export class AcademicsTermUsageReaderService {
  private readonly ddb: DynamoDBClient;
  private readonly table: string;

  constructor() {
    this.ddb = new DynamoDBClient({ region: process.env.AWS_REGION, maxAttempts: 3 });
    this.table = process.env.ACADEMICS_TABLE_NAME || 'edforge-academics-basic';
  }

  async termUsage(tenantId: string, schoolId: string, termId: string): Promise<TermUsage> {
    const exams = await this.anyMatch(
      {
        TableName: this.table,
        IndexName: 'GSI2',
        KeyConditionExpression: 'gsi2pk = :pk',
        FilterExpression: 'tenantId = :t AND schoolId = :s AND (attribute_not_exists(isActive) OR isActive = :true)',
        ExpressionAttributeValues: {
          ':pk': { S: `term#${termId}` },
          ':t': { S: tenantId },
          ':s': { S: schoolId },
          ':true': { BOOL: true },
        },
      },
      Number.POSITIVE_INFINITY,
    );
    if (exams.found) return { exams: true, grades: false, verified: true };

    const grades = await this.anyMatch(
      {
        TableName: this.table,
        IndexName: 'GSI1',
        KeyConditionExpression: 'gsi1pk = :pk AND begins_with(gsi1sk, :grade)',
        FilterExpression: 'termId = :term',
        ExpressionAttributeValues: {
          ':pk': { S: `TENANT#${tenantId}#SCHOOL#${schoolId}` },
          ':grade': { S: 'GRADE#' },
          ':term': { S: termId },
        },
      },
      GRADE_PAGE_BUDGET,
    );
    return { exams: false, grades: grades.found, verified: grades.found || grades.complete };
  }

  /** #1719: the earliest of `dates` with a section or school-day attendance row at the school. */
  async firstAttendanceDate(tenantId: string, schoolId: string, dates: readonly string[]): Promise<string | undefined> {
    const sorted = [...dates].sort();
    for (let i = 0; i < sorted.length; i += ATTENDANCE_DATE_BATCH) {
      const batch = sorted.slice(i, i + ATTENDANCE_DATE_BATCH);
      const found = await Promise.all(batch.map(async (date) => {
        for (const prefix of ['SEC_ATTEND#', 'SCH_ATTEND#']) {
          const hit = await this.anyMatch({
            TableName: this.table,
            IndexName: 'GSI3',
            KeyConditionExpression: 'gsi3pk = :pk AND begins_with(gsi3sk, :p)',
            ExpressionAttributeValues: { ':pk': { S: `TENANT#${tenantId}#SCHOOL#${schoolId}#DATE#${date}` }, ':p': { S: prefix } },
            Limit: 1,
          }, 1);
          if (hit.found) return true;
        }
        return false;
      }));
      const at = found.indexOf(true);
      if (at >= 0) return batch[at];
    }
    return undefined;
  }

  private async anyMatch(
    input: QueryCommandInput,
    pageBudget: number,
  ): Promise<{ found: boolean; complete: boolean }> {
    let startKey: QueryCommandInput['ExclusiveStartKey'];
    for (let page = 0; page < pageBudget; page++) {
      const out = await this.ddb.send(
        new QueryCommand({ ...input, Select: 'COUNT', ExclusiveStartKey: startKey }),
      );
      if ((out.Count ?? 0) > 0) return { found: true, complete: true };
      startKey = out.LastEvaluatedKey;
      if (!startKey) return { found: false, complete: true };
    }
    return { found: false, complete: false };
  }
}
