/**
 * A student's GSI2 partition holds their invoices from every school in the
 * tenant. The student branch of `list` must return only the URL's school:
 * the caller's permission is checked against that school alone.
 *
 * queryGSI positional contract (finance dynamodb-client.service.ts):
 *   (client, indexName, pkValue, skValue, skOperator, filterExpression,
 *    expressionAttributeValues, expressionAttributeNames, limit,
 *    scanIndexForward, exclusiveStartKey)
 */

import { InvoicesService } from './invoices.service';

const SCHOOL_ID = 'school-uuid';
const STUDENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const ctx = {
  tenantId: 'tenant-uuid',
  userId: 'user-1',
  jwtToken: 'jwt',
  role: 'TenantAdmin',
  schoolId: SCHOOL_ID,
} as any;

describe('InvoicesService.list — one student', () => {
  it("keeps the student's invoices to the school in the URL", async () => {
    const dynamoDBClient = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue(null),
      queryGSI: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    };
    const service = new InvoicesService(
      dynamoDBClient as any,
      {} as any,
      { getSchoolName: jest.fn().mockResolvedValue('Test School') } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    await service.list(SCHOOL_ID, ctx, { studentId: STUDENT_ID });

    const call = dynamoDBClient.queryGSI.mock.calls[0];
    expect(call[1]).toBe('GSI2');
    expect(call[5]).toBe('schoolId = :schoolId');
    expect(call[6]).toEqual({ ':schoolId': SCHOOL_ID });
    expect(call[9]).toBe(false);
  });
});
