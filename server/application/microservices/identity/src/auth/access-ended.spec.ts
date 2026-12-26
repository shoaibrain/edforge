/** Removing access stamps the person, so sign-ins with no registered session are covered. */
import { AuthService } from './auth.service';

const service = (updateItem: jest.Mock, rows: unknown[] = []) => ({
  userPoolId: 'pool',
  logger: { log: jest.fn(), error: jest.fn() },
  cognitoClient: { send: jest.fn(async () => ({})) },
  dynamoDBClient: { getSystemClient: () => ({}), query: async () => ({ items: rows }), updateItem },
});
const remove = (s: ReturnType<typeof service>) =>
  AuthService.prototype.invalidateAllUserSessions.call(s as never, 't1', 'u1', 'name', 'user_deleted');

describe('invalidateAllUserSessions stamps accessEndedAt', () => {
  afterEach(() => jest.useRealTimers());

  it('on the person, with no session registered', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-26T00:00:00Z') });
    const updateItem = jest.fn(async () => ({}));
    await expect(remove(service(updateItem))).resolves.toEqual({ revokedCount: 0 });
    expect(updateItem).toHaveBeenCalledWith(expect.anything(), 't1', 'USER#u1', 'SET accessEndedAt = :at',
      { ':at': Date.parse('2026-12-26T00:00:00Z') / 1000 }, 'attribute_exists(entityKey)');
  });

  it('creates no row for a person who has none, and no error for it', async () => {
    const named = (name: string) => jest.fn(async () => { throw Object.assign(new Error(name), { name }); });
    await expect(remove(service(named('ConditionalCheckFailedException')))).resolves.toEqual({ revokedCount: 0 });
  });

  it('a failed stamp still revokes sessions and signs out, then fails', async () => {
    const updateItem = jest.fn().mockRejectedValueOnce(new Error('stamp failed')).mockResolvedValue({});
    const s = service(updateItem, [{ entityKey: 'SESSION#a' }]);
    await expect(remove(s)).rejects.toThrow('stamp failed');
    expect(updateItem.mock.calls[1][2]).toBe('SESSION#a');
    expect(s.cognitoClient.send).toHaveBeenCalledTimes(1);
  });
});
