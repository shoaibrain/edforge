/**
 * A student's GSI2 partition holds their invoices from every school in the
 * tenant. `listForStudents` serves parents and students on the URL's school
 * and feeds callers that cancel or pay by INVOICE#{schoolId}#…, so it must
 * return only that school's invoices.
 *
 * queryGSI positional contract (finance dynamodb-client.service.ts):
 *   (client, indexName, pkValue, skValue, skOperator, filterExpression,
 *    expressionAttributeValues, expressionAttributeNames, limit,
 *    scanIndexForward, exclusiveStartKey)
 */

import { InvoicesService, LIST_FOR_STUDENTS_CONCURRENCY } from './invoices.service';
import { encodeCursor } from '../common/entities/base.entity';

const SCHOOL_ID = 'school-uuid';
const CHILD_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHILD_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const ctx = {
  tenantId: 'tenant-uuid',
  userId: 'parent-1',
  jwtToken: 'jwt',
  role: 'Parent',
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

describe('InvoicesService.listForStudents — school scope', () => {
  it("keeps every child's invoices to the school in the URL", async () => {
    const { service, dynamoDBClient } = serviceWith(
      jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    );

    await service.listForStudents(SCHOOL_ID, [CHILD_A, CHILD_B], ctx, { status: 'issued' });

    const calls = dynamoDBClient.queryGSI.mock.calls;
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call[1]).toBe('GSI2');
      expect(call[5]).toBe('schoolId = :schoolId AND #status = :status');
      expect(call[6]).toEqual({ ':schoolId': SCHOOL_ID, ':status': 'issued' });
    }
  });

  it("reads past pages that hold only another school's invoices", async () => {
    // A child who moved schools: the newest rows read belong to the other
    // school, and the filter drops them all.
    const ours = {
      tenantId: 'tenant-uuid',
      entityKey: `INVOICE#${SCHOOL_ID}#inv-1`,
      invoiceId: 'inv-1',
      invoiceNumber: 'INV-0001',
      schoolId: SCHOOL_ID,
      studentId: CHILD_A,
      status: 'issued',
      createdAt: '2026-05-01T00:00:00.000Z',
      lineItems: [],
      gsi2pk: `TENANT#tenant-uuid#STUDENT#${CHILD_A}`,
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

    const result = await service.listForStudents(SCHOOL_ID, [CHILD_A], ctx, { limit: 10 });

    expect(queryGSI).toHaveBeenCalledTimes(2);
    expect(result.items.map((i) => i.id)).toEqual(['inv-1']);
    expect(result.hasMore).toBe(false);
  });
});

describe('InvoicesService.listForStudents — concurrency (#1948)', () => {
  it('reads every student partition, at most LIST_FOR_STUDENTS_CONCURRENCY at once', async () => {
    let inFlight = 0;
    let peak = 0;
    const queryGSI = jest.fn(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return { items: [], hasMore: false };
    });
    const { service } = serviceWith(queryGSI);
    const ids = Array.from({ length: 40 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    await service.listForStudents(SCHOOL_ID, ids, ctx, {});
    const pks = (queryGSI.mock.calls as unknown as unknown[][]).map((c) => c[2]);
    expect(new Set(pks).size).toBe(40);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(LIST_FOR_STUDENTS_CONCURRENCY);
  });
});
