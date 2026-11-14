/**
 * `GET /users?search=` lowercased the term into a case-sensitive DynamoDB
 * contains(), so "Sita" never matched a user stored as "Sita". Behavioural
 * only: these tests import nothing the old service lacked.
 */
import { BadRequestException } from '@nestjs/common';
import { UsersService } from './users.service';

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

const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64');
const decode = (c?: string) => (c ? JSON.parse(Buffer.from(c, 'base64').toString()) : undefined);
const ids = (r: { items: Array<{ userId: string }> }) => r.items.map((u) => u.userId);

describe('UsersService.searchUsers', () => {
  it.each([['Sita'], ['sita'], ['THAPA'], ['sita thapa'], ['st@']])(
    'tenant-wide: "%s" finds a capitalised record', async (search) => {
      const { svc, query } = build();
      query.mockResolvedValueOnce({ items: [RAM, SITA], hasMore: false });
      expect(ids(await svc.searchUsers(ctx, { search }, 50))).toEqual(['a']);
    },
  );

  it('tenant-wide: the cursor is the key of the last user returned', async () => {
    const { svc, query } = build();
    query.mockResolvedValueOnce({ items: [SITA, { ...SITA, userId: 'c', entityKey: 'USER#c' }], hasMore: false });

    const res = await svc.searchUsers(ctx, { search: 'THAPA' }, 1);

    expect(ids(res)).toEqual(['a']);
    expect(res.hasMore).toBe(true);
    expect(decode(res.lastEvaluatedKey)).toEqual({ tenantId: 'tenant-a', entityKey: 'USER#a' });
  });

  it('tenant-wide filter without a search reads past role rows until the page fills', async () => {
    const { svc, query } = build();
    query
      .mockResolvedValueOnce({ items: [SITA], hasMore: false, lastEvaluatedKey: enc({ tenantId: 'tenant-a', entityKey: 'USER#a#ROLE#s' }) })
      .mockResolvedValueOnce({ items: [RAM], hasMore: false });

    const res = await svc.searchUsers(ctx, { status: 'active' }, 20);

    expect(query).toHaveBeenCalledTimes(2);
    expect(ids(res)).toEqual(['a', 'b']);
    expect(res.hasMore).toBe(false);
  });

  it('a malformed or foreign-tenant cursor is a 400', async () => {
    const { svc } = build();
    await expect(svc.searchUsers(ctx, { search: 'sita' }, 20, 'junk')).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.searchUsers(ctx, { search: 'sita' }, 20, enc({ tenantId: 'tenant-b', entityKey: 'USER#a' })))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('school path: hasMore comes with a cursor that resumes at the next user', async () => {
    const { svc, queryGSI, getItem } = build();
    queryGSI.mockResolvedValue({ items: [{ userId: 'a' }, { userId: 'b' }], hasMore: false });
    getItem.mockImplementation(async (_c: unknown, _t: string, key: string) => (key === 'USER#a' ? SITA : RAM));

    const first = await svc.searchUsers(ctx, { schoolId: 's1' }, 1);
    expect(ids(first)).toEqual(['a']);
    expect(first.hasMore).toBe(true);
    expect(first.lastEvaluatedKey).toBeDefined();

    const second = await svc.searchUsers(ctx, { schoolId: 's1' }, 1, first.lastEvaluatedKey);
    expect(ids(second)).toEqual(['b']);
    expect(second.hasMore).toBe(false);
    expect(second.lastEvaluatedKey).toBeUndefined();
  });

  it('school path: a negative offset cursor starts from the first user', async () => {
    const { svc, queryGSI, getItem } = build();
    queryGSI.mockResolvedValue({ items: [{ userId: 'a' }, { userId: 'b' }], hasMore: false });
    getItem.mockImplementation(async (_c: unknown, _t: string, key: string) => (key === 'USER#a' ? SITA : RAM));
    expect(ids(await svc.searchUsers(ctx, { schoolId: 's1' }, 1, enc({ offset: -3 })))).toEqual(['a']);
  });
});

describe('UsersService.listUsers', () => {
  it('fills the page past role rows and resumes after the last user returned', async () => {
    const { svc, query } = build();
    query
      .mockResolvedValueOnce({ items: [SITA], hasMore: false, lastEvaluatedKey: enc({ tenantId: 'tenant-a', entityKey: 'USER#a#ROLE#s' }) })
      .mockResolvedValueOnce({ items: [RAM, { ...RAM, userId: 'c', entityKey: 'USER#c' }], hasMore: false });

    const res = await svc.listUsers(ctx, 2);

    expect(ids(res)).toEqual(['a', 'b']);
    expect(res.hasMore).toBe(true);
    expect(decode(res.lastEvaluatedKey)).toEqual({ tenantId: 'tenant-a', entityKey: 'USER#b' });
  });
});
