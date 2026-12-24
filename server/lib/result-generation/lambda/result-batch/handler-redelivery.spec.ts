/**
 * The exam-closed event is delivered at least once and a failed run is retried,
 * so running the batch again must never give a student a second card.
 */
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBClient, GetItemCommand, QueryCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';

import { handler } from './handler';

const ddbMock = mockClient(DynamoDBClient);
const event = {
  source: 'edforge.academics-service',
  'detail-type': 'ExamStatusTransitioned',
  detail: { eventType: 'ExamStatusTransitioned', timestamp: '2026-06-01T12:00:00.000Z', tenantId: 't', examId: 'x', schoolId: 's', fromStatus: 'in_progress', toStatus: 'closed' },
} as any;

const table = new Map<string, any>();
let enrollments: string[] = [];
const cards = () => [...table.values()].filter((i) => i.entityType === 'RESULT_CARD');
const run = () => handler(event, {} as any, () => undefined) as Promise<any>;

beforeEach(() => {
  table.clear();
  enrollments = ['a', 'b'];
  ddbMock.reset();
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
    else if (input.IndexName === 'GSI3') items = cards();
    else if (prefix?.startsWith('ENROLLMENT#')) items = enrollments.map((id) => ({ enrollmentId: id, studentId: id }));
    return { Items: items.map((i) => marshall(i, { removeUndefinedValues: true })) };
  });
  ddbMock.on(TransactWriteItemsCommand).callsFake((input) => {
    const items = input.TransactItems.map((t: any) => unmarshall(t.Put.Item));
    const taken = items.map((i: any) => table.has(i.entityKey));
    if (taken.some(Boolean)) {
      throw Object.assign(new Error('cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: taken.map((t: boolean) => ({ Code: t ? 'ConditionalCheckFailed' : 'None' })),
      });
    }
    for (const i of items) table.set(i.entityKey, i);
    return {};
  });
});

it('a redelivered event creates no second card', async () => {
  await run();
  const again = await run();
  expect(cards().map((c) => c.enrollmentId).sort()).toEqual(['a', 'b']);
  expect(again).toMatchObject({ cardsCreated: 0, cardsSkippedIdempotent: 2 });
});

it('two runs that both miss each other\'s cards still write each card once', async () => {
  ddbMock.on(QueryCommand, { IndexName: 'GSI3' }).resolves({ Items: [] });
  await run();
  enrollments = ['a', 'b', 'c'];
  const again = await run();
  expect(cards().map((c) => c.enrollmentId).sort()).toEqual(['a', 'b', 'c']);
  expect(again).toMatchObject({ cardsCreated: 1, cardsSkippedIdempotent: 2 });
});

it('leaves a card that was written under a random id alone', async () => {
  table.set('RESULT_CARD#a#old', { entityType: 'RESULT_CARD', entityKey: 'RESULT_CARD#a#old', enrollmentId: 'a', tenantId: 't' });
  await run();
  expect(cards().map((c) => c.enrollmentId).sort()).toEqual(['a', 'b']);
});

it('a write that was cancelled for another reason fails the run instead of being skipped', async () => {
  ddbMock.on(TransactWriteItemsCommand).rejects(Object.assign(new Error('cancelled'), {
    name: 'TransactionCanceledException',
    CancellationReasons: [{ Code: 'ThrottlingError' }],
  }));
  await expect(run()).rejects.toThrow('cancelled');
});
