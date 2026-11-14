/**
 * `GET /users?search=` lowercased the term into a case-sensitive DynamoDB
 * contains(), so "Sita" never matched a user stored as "Sita".
 */
import { UsersService, userMatchesSearch } from './users.service';

const ctx = { tenantId: 'tenant-a', userId: 'u', jwtToken: 'jwt' } as any;

const user = (id: string, first: string, last: string, email: string) => ({
  tenantId: 'tenant-a', entityKey: `USER#${id}`, entityType: 'USER', userId: id,
  firstName: first, lastName: last, email, globalRole: 'User', status: 'active',
});

const SITA = user('a', 'Sita', 'Thapa', 'st@example.test');
const RAM = user('b', 'Ram', 'Gurung', 'ram@example.test');

function build() {
  const query = jest.fn();
  const queryGSI = jest.fn();
  const getItem = jest.fn();
  const dynamoDBClient: any = { getClient: jest.fn().mockResolvedValue({}), query, queryGSI, getItem };
  const svc = new (UsersService as any)(dynamoDBClient, {}, {}, {}, {}, {}, {}) as UsersService;
  return { svc, query, queryGSI, getItem };
}

const decode = (c?: string) => (c ? JSON.parse(Buffer.from(c, 'base64').toString()) : undefined);

describe('userMatchesSearch', () => {
  it.each(['sita', 'thapa', 'sita thapa', 'st@'])('matches "%s" on a capitalised record', (term) => {
    expect(userMatchesSearch(SITA as any, term)).toBe(true);
  });
  it('does not match an unrelated user', () => {
    expect(userMatchesSearch(RAM as any, 'sita')).toBe(false);
  });
});

describe('UsersService.searchUsers', () => {
  it('tenant-wide: matches a capitalised name in memory, not with a case-sensitive contains()', async () => {
    const { svc, query } = build();
    query.mockResolvedValueOnce({ items: [RAM, SITA], hasMore: false });

    const res = await svc.searchUsers(ctx, { search: 'Sita' }, 50);

    expect(query.mock.calls[0][3]).toBe('entityType = :type');
    expect(query.mock.calls[0][4]).toEqual({ ':type': 'USER' });
    expect(res.items.map((u) => u.userId)).toEqual(['a']);
    expect(res.hasMore).toBe(false);
  });

  it('tenant-wide: the cursor is the key of the last user returned', async () => {
    const { svc, query } = build();
    query.mockResolvedValueOnce({ items: [SITA, { ...SITA, userId: 'c', entityKey: 'USER#c' }], hasMore: false });

    const res = await svc.searchUsers(ctx, { search: 'THAPA' }, 1);

    expect(res.items.map((u) => u.userId)).toEqual(['a']);
    expect(res.hasMore).toBe(true);
    expect(decode(res.lastEvaluatedKey)).toEqual({ tenantId: 'tenant-a', entityKey: 'USER#a' });
  });

  it('tenant-wide filter without a search: a read with a LastEvaluatedKey has more', async () => {
    const { svc, query } = build();
    const lek = Buffer.from(JSON.stringify({ tenantId: 'tenant-a', entityKey: 'USER#z' })).toString('base64');
    query.mockResolvedValueOnce({ items: [SITA], hasMore: false, lastEvaluatedKey: lek });

    const res = await svc.searchUsers(ctx, { status: 'active' }, 20);

    expect(res.hasMore).toBe(true);
    expect(decode(res.lastEvaluatedKey)).toEqual({ tenantId: 'tenant-a', entityKey: 'USER#z' });
  });

  it('school path: hasMore comes with a cursor that resumes at the next user', async () => {
    const { svc, queryGSI, getItem } = build();
    const roles = { items: [{ userId: 'a' }, { userId: 'b' }], hasMore: false };
    queryGSI.mockResolvedValue(roles);
    getItem.mockImplementation(async (_c: unknown, _t: string, key: string) => (key === 'USER#a' ? SITA : RAM));

    const first = await svc.searchUsers(ctx, { schoolId: 's1' }, 1);
    expect(first.items.map((u) => u.userId)).toEqual(['a']);
    expect(first.hasMore).toBe(true);
    expect(first.lastEvaluatedKey).toBeDefined();

    const second = await svc.searchUsers(ctx, { schoolId: 's1' }, 1, first.lastEvaluatedKey);
    expect(second.items.map((u) => u.userId)).toEqual(['b']);
    expect(second.hasMore).toBe(false);
    expect(second.lastEvaluatedKey).toBeUndefined();
  });
});
