/**
 * CORE-3.B07/3.B08 — finance reads academic years from the identity table and
 * enrollment rows from the academics table through its tenant-tagged session.
 */

import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DirectReads } from './direct-reads';
import type { RequestContext } from '../entities/base.entity';

const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt-1', role: 'Accountant', schoolId: 'school-1' } as unknown as RequestContext;
const AY = { yearId: 'ay-1', name: '2082', startDate: '2025-04-14', endDate: '2026-04-13' };
const ROW = { tenantId: 't1', entityKey: 'SCHOOL#school-1#YEAR#ay-1', entityType: 'ACADEMIC_YEAR', ...AY, isCurrent: true };

function fakeClient(pages: Array<{ Items?: unknown[]; LastEvaluatedKey?: Record<string, unknown> }>) {
  const send = jest.fn();
  for (const page of pages) send.mockResolvedValueOnce(page);
  const clientFor = jest.fn(async () => ({ send }) as unknown as DynamoDBDocumentClient);
  return { send, clientFor };
}

describe('DirectReads.academicYears (CORE-3.B07)', () => {
  afterEach(() => delete process.env.IDENTITY_TABLE_NAME);

  it('queries the identity table in the caller\'s tenant, reads every page and projects the rows', async () => {
    process.env.IDENTITY_TABLE_NAME = 'edforge-identity-basic';
    const { send, clientFor } = fakeClient([
      { Items: [ROW, { ...ROW, yearId: undefined }], LastEvaluatedKey: { k: 1 } },
      { Items: [{ ...ROW, yearId: 'ay-2', name: '2083', startDate: undefined }] },
    ]);

    const years = await new DirectReads(clientFor).academicYears('school-1', ctx);

    expect(clientFor).toHaveBeenCalledWith('t1', 'jwt-1');
    expect(years).toEqual([AY, { yearId: 'ay-2', name: '2083', startDate: undefined, endDate: AY.endDate }]);
    const first = send.mock.calls[0][0].params;
    expect(first).toMatchObject({
      TableName: 'edforge-identity-basic',
      KeyConditionExpression: 'tenantId = :tenantId AND begins_with(entityKey, :skPrefix)',
      FilterExpression: 'entityType = :entityType',
      ExpressionAttributeValues: { ':tenantId': 't1', ':skPrefix': 'SCHOOL#school-1#YEAR#', ':entityType': 'ACADEMIC_YEAR' },
    });
    expect(send.mock.calls[1][0].params.ExclusiveStartKey).toEqual({ k: 1 });
  });

  it('a read that never finishes throws instead of answering with part of the list', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [ROW], LastEvaluatedKey: { k: 1 } });
    const reads = new DirectReads(async () => ({ send }) as unknown as DynamoDBDocumentClient);
    await expect(reads.academicYears('school-1', ctx)).rejects.toThrow(/unfinished/);
  });
});

describe('DirectReads enrollment reads (CORE-3.B08)', () => {
  afterEach(() => delete process.env.ACADEMICS_TABLE_NAME);

  it('enrollmentTypesForYear reads the school year\'s enrollment rows to the end, in the caller\'s tenant', async () => {
    process.env.ACADEMICS_TABLE_NAME = 'edforge-academics-basic';
    const { send, clientFor } = fakeClient([
      { Items: [{ studentId: 's1', enrollmentType: 'new' }, { studentId: 's3' }], LastEvaluatedKey: { k: 1 } },
      { Items: [{ studentId: 's2', enrollmentType: 'returning' }] },
    ]);

    const types = await new DirectReads(clientFor).enrollmentTypesForYear('school-1', 'ay-1', ctx);

    expect([...types]).toEqual([['s1', 'new'], ['s2', 'returning']]);
    expect(clientFor).toHaveBeenCalledWith('t1', 'jwt-1');
    expect(send.mock.calls[0][0].params).toMatchObject({
      TableName: 'edforge-academics-basic',
      ExpressionAttributeValues: { ':tenantId': 't1', ':skPrefix': 'ENROLLMENT#school-1#ay-1#' },
    });
    expect(send.mock.calls[0][0].params.FilterExpression).toBeUndefined();
  });

  it('studentEnrollment answers as academics\' route does: the row, the enrollment-date fallback, or not enrolled', async () => {
    const { send, clientFor } = fakeClient([
      { Item: { enrollmentType: 'transfer', entryDate: '2025-08-01T00:00:00Z', entrySource: 'import' } },
      { Item: { enrollmentType: 'new', enrollmentDate: '2025-04-20' } },
      {},
    ] as never);
    const reads = new DirectReads(clientFor);

    await expect(reads.studentEnrollment('school-1', 'ay-1', 's1', ctx)).resolves.toEqual({
      enrollmentType: 'transfer', entryDate: '2025-08-01T00:00:00Z', entrySource: 'import',
    });
    expect(send.mock.calls[0][0].params).toEqual({
      TableName: 'edforge-academics-basic',
      Key: { tenantId: 't1', entityKey: 'ENROLLMENT#school-1#ay-1#s1' },
    });
    await expect(reads.studentEnrollment('school-1', 'ay-1', 's1', ctx)).resolves.toEqual({ enrollmentType: 'new', entryDate: '2025-04-20' });
    await expect(reads.studentEnrollment('school-1', 'ay-1', 's1', ctx)).resolves.toEqual({ enrollmentType: null });
  });
});
