/**
 * `GET /users?search=` on DynamoDB Local: case-insensitive, and complete when
 * paged to the end. The term used to go into a case-sensitive contains().
 */
import 'reflect-metadata';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchWriteCommand, DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { UsersService } from '../../microservices/identity/src/users/users.service';
import { DynamoDBClientService } from '../../microservices/identity/src/common/services/dynamodb-client.service';
import { createUserEntity, User } from '../../microservices/identity/src/common/entities/user.entity';
import { createRoleAssignment } from '../../microservices/identity/src/common/entities/role-assignment.entity';
import { names } from './realistic-names';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `identity-users-search-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-111111111111';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-222222222222';
const ctx = { tenantId: TENANT, userId: 'op', jwtToken: 'jwt' } as any;

/** The spec's own ground truth: case-insensitive on email, name parts, full name, display name. */
function userMatchesSearch(u: User, term: string): boolean {
  const norm = (v?: string) => (v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  return [u.email, u.firstName, u.lastName, `${u.firstName} ${u.lastName}`, u.displayName].some((c) => norm(c).includes(norm(term)));
}

describe('identity users search (DynamoDB Local)', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let ddb: DynamoDBClientService;
  const users: User[] = [];

  const service = () => new (UsersService as any)(ddb, {}, {}, {}, {}, {}, {}) as UsersService;

  async function pageAll(search: string, limit: number, schoolId?: string) {
    const got: string[] = [];
    let cursor: string | undefined;
    for (let requests = 1; requests <= 500; requests++) {
      const res = await service().searchUsers(ctx, { search, schoolId }, limit, cursor);
      got.push(...res.items.map((u) => u.userId));
      if (res.hasMore) expect(res.lastEvaluatedKey).toBeDefined();
      if (!res.hasMore) return got;
      cursor = res.lastEvaluatedKey;
    }
    throw new Error('paging did not terminate');
  }

  beforeAll(async () => {
    raw = new DynamoDBClient({ endpoint: ENDPOINT, region: 'us-east-1', credentials: { accessKeyId: 't', secretAccessKey: 't' } });
    await raw.send(new CreateTableCommand({
      TableName: TABLE, BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'tenantId', KeyType: 'HASH' }, { AttributeName: 'entityKey', KeyType: 'RANGE' }],
      AttributeDefinitions: ['tenantId', 'entityKey', 'gsi3pk', 'gsi3sk'].map((a) => ({ AttributeName: a, AttributeType: 'S' })),
      GlobalSecondaryIndexes: [{
        IndexName: 'GSI3',
        KeySchema: [{ AttributeName: 'gsi3pk', KeyType: 'HASH' }, { AttributeName: 'gsi3sk', KeyType: 'RANGE' }],
        Projection: { ProjectionType: 'ALL' },
      }],
    }));
    doc = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
    process.env.TABLE_NAME = TABLE;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc as any);

    const rows: Record<string, unknown>[] = [];
    names(400, 11).forEach(({ first, last }, i) => {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      const u = createUserEntity(TENANT, id, {
        email: `user${i}@example.test`, cognitoUsername: `user${i}`, firstName: first, lastName: last,
        globalRole: 'User', status: 'active',
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', createdBy: 's', updatedBy: 's', version: 1,
      } as any);
      users.push(u);
      rows.push(u as any);
      // Role rows share the USER# prefix and are filtered out by entityType.
      if (i % 2 === 0) rows.push(createRoleAssignment(TENANT, id, SCHOOL, 'Teacher' as any, 'seed') as any);
    });
    for (let i = 0; i < rows.length; i += 25) {
      await doc.send(new BatchWriteCommand({ RequestItems: { [TABLE]: rows.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })) } }));
    }
  }, 120000);

  afterAll(async () => {
    await raw.send(new DeleteTableCommand({ TableName: TABLE })).catch(() => undefined);
    raw.destroy();
  });

  it.each([['Sita'], ['sita'], ['SITA'], ['Thapa'], ['sh']])(
    'tenant-wide "%s" paged to the end at limit 20 returns every match exactly once',
    async (term) => {
      const truth = users.filter((u) => userMatchesSearch(u, term.toLowerCase())).map((u) => u.userId).sort();
      expect(truth.length).toBeGreaterThan(0);
      const got = await pageAll(term, 20);
      expect(got.length).toBe(new Set(got).size);
      expect([...got].sort()).toEqual(truth);
    },
  );

  it('a full name, as typed with capitals, finds that user', async () => {
    const target = users[7];
    const got = await pageAll(`${target.firstName} ${target.lastName.toUpperCase()}`, 20);
    expect(got).toContain(target.userId);
  });

  it('a capitalised first name finds the user at limit 100, the settings page call', async () => {
    const got = await pageAll('Sita', 100);
    expect(got.length).toBe(users.filter((u) => /sita/i.test(u.firstName)).length);
  });

  it('a status filter without a search pages past role rows to every user', async () => {
    const got: string[] = [];
    let cursor: string | undefined;
    for (let requests = 1; requests <= 500; requests++) {
      const res = await service().searchUsers(ctx, { status: 'active' }, 20, cursor);
      got.push(...res.items.map((u) => u.userId));
      if (res.hasMore) expect(res.lastEvaluatedKey).toBeDefined();
      if (!res.hasMore) break;
      cursor = res.lastEvaluatedKey;
    }
    expect(got.length).toBe(new Set(got).size);
    expect([...got].sort()).toEqual(users.map((u) => u.userId).sort());
  });

  it('the unfiltered users list fills every page and reaches every user once', async () => {
    const got: string[] = [];
    let cursor: string | undefined;
    const sizes: number[] = [];
    for (let requests = 1; requests <= 500; requests++) {
      const res = await service().listUsers(ctx, 20, cursor);
      got.push(...res.items.map((u) => u.userId));
      sizes.push(res.items.length);
      if (res.hasMore) expect(res.lastEvaluatedKey).toBeDefined();
      if (!res.hasMore) break;
      cursor = res.lastEvaluatedKey;
    }
    expect(got.length).toBe(new Set(got).size);
    expect([...got].sort()).toEqual(users.map((u) => u.userId).sort());
    expect(sizes.slice(0, -1).every((n) => n === 20)).toBe(true);
  });

  it('school path: search is case-insensitive and paging carries a cursor', async () => {
    const inSchool = new Set(users.filter((_, i) => i % 2 === 0).map((u) => u.userId));
    const truth = users.filter((u) => inSchool.has(u.userId) && userMatchesSearch(u, 'thapa')).map((u) => u.userId).sort();
    const got = await pageAll('THAPA', 5, SCHOOL);
    expect([...got].sort()).toEqual(truth);
  });
});
