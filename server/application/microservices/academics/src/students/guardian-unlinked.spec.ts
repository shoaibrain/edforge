/**
 * CORE-5.B14 (LC-14) — the GUARDIAN_UNLINKED outbox handler publishes a
 * signed `GuardianUnlinked` event with the user's link rows still at the
 * school; a rejected publish throws so the outbox retries it.
 */
import { Logger } from '@nestjs/common';
import { PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { detailSignatureValid } from '@app/common-utils';
import { GuardianUnlinkedPublisher, guardianUnlinkedItem } from './guardian-unlinked';

const T = 'tenant-a';
const KEY = 'k';
const ENV = { EVENT_BUS_NAME: 'bus', JOB_CONTEXT_KEY: KEY };

function build(pages: Array<{ Items: unknown[]; LastEvaluatedKey?: Record<string, unknown> }>, putResult: Record<string, unknown> = { FailedEntryCount: 0 }) {
  const query = jest.fn();
  for (const p of pages) query.mockResolvedValueOnce(p);
  const ddb = { getTableName: () => 'edforge-academics-basic', getSystemClient: () => ({ send: query }) };
  const send = jest.fn().mockResolvedValue(putResult);
  return { publisher: new GuardianUnlinkedPublisher(ddb as never, ENV, { send } as never), query, send };
}

describe('GuardianUnlinked publisher (CORE-5.B14)', () => {
  beforeEach(() => { for (const l of ['log', 'error'] as const) jest.spyOn(Logger.prototype, l).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('counts the user\'s link rows still at the school (every page, consistent) and publishes a signed event', async () => {
    const { publisher, query, send } = build([{ Items: [{}], LastEvaluatedKey: { k: 1 } }, { Items: [{}] }]);
    const detail = await publisher.handle(guardianUnlinkedItem(T, { userId: 'u1', schoolId: 'school-1', studentId: 's1' }));
    expect(detail).toMatchObject({ eventType: 'GuardianUnlinked', tenantId: T, schoolId: 'school-1', userId: 'u1', studentId: 's1', remainingLinkedStudentsAtSchool: 2 });
    expect(query.mock.calls[0][0].params).toMatchObject({
      KeyConditionExpression: 'tenantId = :t AND begins_with(entityKey, :p)',
      FilterExpression: 'schoolId = :s',
      ExpressionAttributeValues: { ':t': T, ':p': 'GUARDIAN_LINK#u1#', ':s': 'school-1' },
      ConsistentRead: true,
    });
    expect(query.mock.calls[1][0].params.ExclusiveStartKey).toEqual({ k: 1 });
    const cmd = send.mock.calls[0][0];
    expect(PutEventsCommand).toHaveBeenCalled();
    const [entry] = (cmd.params ?? cmd.input).Entries;
    expect(entry).toMatchObject({ Source: 'edforge.academics-service', DetailType: 'GuardianUnlinked', EventBusName: 'bus' });
    const published = JSON.parse(entry.Detail);
    expect(detailSignatureValid(published, KEY)).toBe(true);
    expect(detailSignatureValid({ ...published, remainingLinkedStudentsAtSchool: 0 }, KEY)).toBe(false);
  });

  it('a rejected publish or a missing bus throws, so the outbox retries', async () => {
    const item = guardianUnlinkedItem(T, { userId: 'u1', schoolId: 'school-1', studentId: 's1' });
    await expect(build([{ Items: [] }], { FailedEntryCount: 1, Entries: [{ ErrorCode: 'ThrottlingException' }] }).publisher.handle(item)).rejects.toThrow('ThrottlingException');
    const ddb = { getTableName: () => 't', getSystemClient: () => ({ send: jest.fn() }) };
    await expect(new GuardianUnlinkedPublisher(ddb as never, { JOB_CONTEXT_KEY: KEY }, { send: jest.fn() } as never).handle(item)).rejects.toThrow('EVENT_BUS_NAME');
  });

  it('a malformed item completes without publishing', async () => {
    const { publisher, send } = build([]);
    await expect(publisher.handle({ ...guardianUnlinkedItem(T, { userId: 'u1', schoolId: 's', studentId: 'x' }), payload: {} })).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });
});
