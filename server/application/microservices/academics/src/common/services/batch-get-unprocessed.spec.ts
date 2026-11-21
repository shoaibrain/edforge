/**
 * ACAD-7.B03 — batchGetItems retries DynamoDB's UnprocessedKeys, so a
 * throttled key is read rather than reported absent (a blank reporting ID).
 */
import { DynamoDBClientService } from './dynamodb-client.service';

describe('batchGetItems UnprocessedKeys', () => {
  const svc = () => new DynamoDBClientService();
  const T = () => (svc() as any).tableName as string;

  it('reads the unprocessed keys on a retry', async () => {
    const table = T();
    const send = jest.fn()
      .mockResolvedValueOnce({ Responses: { [table]: [{ id: 'a' }] }, UnprocessedKeys: { [table]: { Keys: [{ tenantId: 't', entityKey: 'b' }] } } })
      .mockResolvedValueOnce({ Responses: { [table]: [{ id: 'b' }] } });
    const out = await svc().batchGetItems<{ id: string }>({ send } as any, [{ tenantId: 't', entityKey: 'a' }, { tenantId: 't', entityKey: 'b' }]);
    expect(out.map((r) => r.id)).toEqual(['a', 'b']);
    expect(send.mock.calls[1][0].params.RequestItems[table].Keys).toEqual([{ tenantId: 't', entityKey: 'b' }]);
  });

  it('fails instead of returning a short list when keys stay unprocessed', async () => {
    const table = T();
    const send = jest.fn().mockResolvedValue({ Responses: { [table]: [] }, UnprocessedKeys: { [table]: { Keys: [{ tenantId: 't', entityKey: 'b' }] } } });
    await expect(svc().batchGetItems({ send } as any, [{ tenantId: 't', entityKey: 'b' }])).rejects.toThrow('still unprocessed');
    expect(send).toHaveBeenCalledTimes(5);
  });
});
