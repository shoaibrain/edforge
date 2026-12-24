/** The batch must hand each enrollment's grade to the aggregation, or one exam ranks every grade together. */
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBClient, GetItemCommand, QueryCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';

import { handler } from './handler';

const ddbMock = mockClient(DynamoDBClient);
const students: Array<[id: string, gradeLevel: string, rawScore: number]> = [['a', '6', 90], ['b', '6', 70], ['c', '7', 80]];

it('writes each card with its position within its own grade', async () => {
  ddbMock.on(GetItemCommand).callsFake((input) => {
    const key = unmarshall(input.Key).entityKey as string;
    if (key.startsWith('EXAM#')) return { Item: marshall({ academicYearId: 'y', termId: 't1', examType: 'final', isActive: true }) };
    if (key.startsWith('GRADEPOLICYDEFAULT#')) return { Item: marshall({ policyId: 'p' }) };
    if (key.startsWith('GRADEPOLICY#')) {
      return { Item: marshall({ policyId: 'p', isDefault: true, isActive: true, letterGrades: [{ letter: 'A', minPercentage: 0, maxPercentage: 100, gpaPoints: 4, isPassing: true }] }) };
    }
    return {};
  });
  ddbMock.on(QueryCommand).callsFake((input) => {
    const prefix = input.ExpressionAttributeValues?.[':sk']?.S as string | undefined;
    let items: object[] = [];
    if (input.IndexName === 'GSI2') items = [{ examCourseId: 'm', courseId: 'm', maxMarks: 100 }];
    else if (prefix?.startsWith('exam-score#')) items = students.map(([id, , rawScore]) => ({ examCourseId: 'm', enrollmentId: id, rawScore }));
    else if (prefix?.startsWith('ENROLLMENT#')) items = students.map(([id, gradeLevel]) => ({ enrollmentId: id, studentId: id, gradeLevel }));
    return { Items: items.map((i) => marshall(i)) };
  });
  ddbMock.on(TransactWriteItemsCommand).resolves({});

  await handler({ detail: { toStatus: 'closed', tenantId: 't', examId: 'x', schoolId: 's' } } as any, {} as any, () => undefined);

  const cards = ddbMock.commandCalls(TransactWriteItemsCommand)
    .flatMap((c) => c.args[0].input.TransactItems!)
    .map((t) => unmarshall(t.Put!.Item!));
  expect(Object.fromEntries(cards.map((c) => [c.enrollmentId, c.classRank]))).toEqual({ a: 1, b: 2, c: 1 });
});
