import { Injectable } from '@nestjs/common';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, type QueryCommandInput } from '@aws-sdk/lib-dynamodb';
import { contactBlockOf, type ContactBlock, type ContactGuardian } from '@app/common-utils';

type GuardianEntry = ContactGuardian & { guardianId?: string };

/**
 * The tenant's "no contact" answer (`contactBlockOf`) from the academics student records, read through the identity
 * function role: GSI1 `TENANT#<t>#SCHOOL#<s>` / `STUDENT#…`, school by school. Every school has to be named, and a
 * failed read throws, so that nobody is given a login on a partial answer.
 */
@Injectable()
export class AcademicsContactMarksReaderService {
  private readonly ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.AWS_REGION, maxAttempts: 3 }));
  private readonly table = process.env.ACADEMICS_TABLE_NAME || 'edforge-academics-basic';

  /** `also` is a login to judge by the same rule as the entries on record: ask `block.login(also.userId)`. */
  async contactBlock(tenantId: string, schoolIds: string[], studentId?: string, also?: ContactGuardian): Promise<{ block: ContactBlock; studentGuardians: GuardianEntry[] }> {
    const guardians: GuardianEntry[] = [];
    const studentGuardians: GuardianEntry[] = [];
    for (const schoolId of schoolIds) {
      let startKey: QueryCommandInput['ExclusiveStartKey'];
      do {
        const out = await this.ddb.send(
          new QueryCommand({
            TableName: this.table,
            IndexName: 'GSI1',
            KeyConditionExpression: 'gsi1pk = :pk AND begins_with(gsi1sk, :student)',
            FilterExpression: 'tenantId = :t AND entityType = :type',
            ProjectionExpression: 'studentId, guardians',
            ExpressionAttributeValues: {
              ':pk': `TENANT#${tenantId}#SCHOOL#${schoolId}`,
              ':student': 'STUDENT#',
              ':t': tenantId,
              ':type': 'STUDENT',
            },
            ExclusiveStartKey: startKey,
          }),
        );
        for (const item of out.Items ?? []) {
          const entries = (item.guardians as GuardianEntry[] | undefined) ?? [];
          guardians.push(...entries);
          if (item.studentId === studentId) studentGuardians.push(...entries);
        }
        startKey = out.LastEvaluatedKey;
      } while (startKey);
    }
    return { block: contactBlockOf(also ? [...guardians, also] : guardians), studentGuardians };
  }
}
