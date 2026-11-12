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
import { encodeCursor } from '../common/entities/base.entity';

const SCHOOL_ID = 'school-uuid';
const STUDENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const ctx = {
  tenantId: 'tenant-uuid',
  userId: 'user-1',
  jwtToken: 'jwt',
  role: 'TenantAdmin',
  schoolId: SCHOOL_ID,
} as any;

function serviceWith(queryGSI: jest.Mock) {
  const dynamoDBClient = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(null),
    queryGSI,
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
  return { service, dynamoDBClient };
}

describe('InvoicesService.list — one student', () => {
  it("keeps the student's invoices to the school in the URL", async () => {
    const { service, dynamoDBClient } = serviceWith(jest.fn().mockResolvedValue({ items: [], hasMore: false }));

    await service.list(SCHOOL_ID, ctx, { studentId: STUDENT_ID });

    const call = dynamoDBClient.queryGSI.mock.calls[0];
    expect(call[1]).toBe('GSI2');
    expect(call[5]).toBe('schoolId = :schoolId');
    expect(call[6]).toEqual({ ':schoolId': SCHOOL_ID });
    expect(call[9]).toBe(false);
  });

  it('reads past pages that hold only another school\'s invoices', async () => {
    // A student who moved schools: the newest rows read belong to the other
    // school, and the filter drops them all.
    const ours = {
      tenantId: 'tenant-uuid',
      entityKey: `INVOICE#${SCHOOL_ID}#inv-1`,
      invoiceId: 'inv-1',
      invoiceNumber: 'INV-0001',
      schoolId: SCHOOL_ID,
      studentId: STUDENT_ID,
      status: 'issued',
      createdAt: '2026-05-01T00:00:00.000Z',
      lineItems: [],
      gsi2pk: `TENANT#tenant-uuid#STUDENT#${STUDENT_ID}`,
      gsi2sk: 'INVOICE#2026-05-01',
    };
    const queryGSI = jest
      .fn()
      .mockResolvedValueOnce({
        items: [],
        hasMore: true,
        lastEvaluatedKey: encodeCursor({ tenantId: 'tenant-uuid', entityKey: 'INVOICE#other#x' }),
      })
      .mockResolvedValueOnce({ items: [ours], hasMore: false });
    const { service } = serviceWith(queryGSI);

    const result = await service.list(SCHOOL_ID, ctx, { studentId: STUDENT_ID, limit: 10 });

    expect(queryGSI).toHaveBeenCalledTimes(2);
    expect(result.items.map((i) => i.id)).toEqual(['inv-1']);
    expect(result.hasMore).toBe(false);
  });
});
