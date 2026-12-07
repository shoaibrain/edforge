jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn().mockImplementation(() => ({ send: jest.fn() })),
  QueryCommand: jest.fn((input) => ({ input })),
}));

import { AcademicsTermUsageReaderService } from './academics-term-usage-reader.service';

function makeReader(pages: Array<{ Count: number; LastEvaluatedKey?: Record<string, unknown> }>) {
  const send = jest.fn();
  for (const p of pages) send.mockResolvedValueOnce(p);
  const reader = new AcademicsTermUsageReaderService();
  (reader as any).ddb = { send };
  return { reader, send };
}

const more = { gsi1pk: { S: 'x' } };

describe('AcademicsTermUsageReaderService.termUsage', () => {
  it('finds exams on the term index, scoped to the tenant and school, and skips the gradebook', async () => {
    const { reader, send } = makeReader([{ Count: 1 }]);
    await expect(reader.termUsage('tenant-1', 'school-1', 'term-1')).resolves.toEqual({ exams: true, grades: false, verified: true });
    expect(send).toHaveBeenCalledTimes(1);
    const input = send.mock.calls[0][0].input;
    expect(input).toMatchObject({
      TableName: 'edforge-academics-basic',
      IndexName: 'GSI2',
      KeyConditionExpression: 'gsi2pk = :pk',
      Select: 'COUNT',
    });
    expect(input.FilterExpression).toContain('tenantId = :t AND schoolId = :s');
    expect(input.ExpressionAttributeValues).toMatchObject({ ':pk': { S: 'term#term-1' }, ':t': { S: 'tenant-1' }, ':s': { S: 'school-1' } });
  });

  it('pages the exam index, then finds marks in the school gradebook', async () => {
    const { reader, send } = makeReader([{ Count: 0, LastEvaluatedKey: more }, { Count: 0 }, { Count: 0, LastEvaluatedKey: more }, { Count: 2 }]);
    await expect(reader.termUsage('tenant-1', 'school-1', 'term-1')).resolves.toEqual({ exams: false, grades: true, verified: true });
    expect(send.mock.calls[1][0].input.ExclusiveStartKey).toBe(more);
    const grade = send.mock.calls[2][0].input;
    expect(grade).toMatchObject({
      IndexName: 'GSI1',
      KeyConditionExpression: 'gsi1pk = :pk AND begins_with(gsi1sk, :grade)',
      FilterExpression: 'termId = :term',
    });
    expect(grade.ExpressionAttributeValues).toMatchObject({
      ':pk': { S: 'TENANT#tenant-1#SCHOOL#school-1' },
      ':grade': { S: 'GRADE#' },
      ':term': { S: 'term-1' },
    });
  });

  it('reports an unused term as verified once both reads end', async () => {
    const { reader } = makeReader([{ Count: 0 }, { Count: 0 }]);
    await expect(reader.termUsage('tenant-1', 'school-1', 'term-1')).resolves.toEqual({ exams: false, grades: false, verified: true });
  });

  it('reports unverified when the gradebook outlasts the page budget', async () => {
    const { reader, send } = makeReader([{ Count: 0 }, ...Array.from({ length: 25 }, () => ({ Count: 0, LastEvaluatedKey: more }))]);
    await expect(reader.termUsage('tenant-1', 'school-1', 'term-1')).resolves.toEqual({ exams: false, grades: false, verified: false });
    expect(send).toHaveBeenCalledTimes(26);
  });

  it('propagates a read failure instead of allowing the delete', async () => {
    const send = jest.fn().mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
    const reader = new AcademicsTermUsageReaderService();
    (reader as any).ddb = { send };
    await expect(reader.termUsage('tenant-1', 'school-1', 'term-1')).rejects.toThrow('denied');
  });
});
