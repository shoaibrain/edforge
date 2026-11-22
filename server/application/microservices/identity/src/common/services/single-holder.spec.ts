import { claimSingleHolder } from './single-holder';

type Row = Record<string, unknown> & { entityKey: string };

function fakeDdb(rows: Record<string, Row>) {
  return {
    getTableName: () => 'table',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
    transactWrite: jest.fn(async () => undefined),
  };
}

const setTarget = (key: string) => ({ Update: { TableName: 'table', Key: { tenantId: 't', entityKey: key }, UpdateExpression: 'SET isCurrent = :true' } });
const clear = { UpdateExpression: 'SET isCurrent = :false', ExpressionAttributeValues: { ':false': false } };
const holds = (row: Record<string, unknown>) => row.isCurrent === true;
const clearedKeys = (ddb: ReturnType<typeof fakeDdb>) =>
  (ddb.transactWrite.mock.calls[0] as unknown as [unknown, Array<{ Update?: { Key: { entityKey: string }; UpdateExpression: string } }>])[1]
    .filter((i) => i.Update?.UpdateExpression === clear.UpdateExpression)
    .map((i) => i.Update!.Key.entityKey);

describe('claimSingleHolder (ACAD-7.B09)', () => {
  it('reads the lock row with a strongly consistent read', async () => {
    const ddb = fakeDdb({});
    await claimSingleHolder(ddb as never, {} as never, 't', {
      lockKey: 'LOCK', targetKey: 'B', setTarget: setTarget('B'), flagged: async () => [], holds, clear,
    });
    expect(ddb.getItem).toHaveBeenCalledWith({}, 't', 'LOCK', true);
  });

  it('clears the holder the lock recorded when a stale flagged read misses it', async () => {
    const ddb = fakeDdb({
      LOCK: { entityKey: 'LOCK', holderKey: 'A', version: 2 },
      A: { entityKey: 'A', isCurrent: true },
    });
    const result = await claimSingleHolder(ddb as never, {} as never, 't', {
      lockKey: 'LOCK', targetKey: 'B', setTarget: setTarget('B'), flagged: async () => [], holds, clear,
    });
    expect(result).toBe('claimed');
    expect(ddb.getItem).toHaveBeenCalledWith({}, 't', 'A', true);
    expect(clearedKeys(ddb)).toEqual(['A']);
  });

  it('does not clear a recorded holder that no longer carries the flag, and onlyIfNone still claims', async () => {
    const ddb = fakeDdb({
      LOCK: { entityKey: 'LOCK', holderKey: 'A', version: 2 },
      A: { entityKey: 'A', isCurrent: false },
    });
    const result = await claimSingleHolder(ddb as never, {} as never, 't', {
      lockKey: 'LOCK', targetKey: 'B', setTarget: setTarget('B'), flagged: async () => [], holds, clear, onlyIfNone: true,
    });
    expect(result).toBe('claimed');
    expect(clearedKeys(ddb)).toEqual([]);
  });

  it('onlyIfNone answers held when the recorded holder still carries the flag', async () => {
    const ddb = fakeDdb({
      LOCK: { entityKey: 'LOCK', holderKey: 'A', version: 2 },
      A: { entityKey: 'A', isCurrent: true },
    });
    const result = await claimSingleHolder(ddb as never, {} as never, 't', {
      lockKey: 'LOCK', targetKey: 'B', setTarget: setTarget('B'), flagged: async () => [], holds, clear, onlyIfNone: true,
    });
    expect(result).toBe('held');
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('a recorded holder the flagged read already found is cleared once', async () => {
    const ddb = fakeDdb({
      LOCK: { entityKey: 'LOCK', holderKey: 'A', version: 2 },
      A: { entityKey: 'A', isCurrent: true },
    });
    await claimSingleHolder(ddb as never, {} as never, 't', {
      lockKey: 'LOCK', targetKey: 'B', setTarget: setTarget('B'), flagged: async () => [{ entityKey: 'A' }], holds, clear,
    });
    expect(clearedKeys(ddb)).toEqual(['A']);
    expect(ddb.getItem).toHaveBeenCalledTimes(1);
  });
});
