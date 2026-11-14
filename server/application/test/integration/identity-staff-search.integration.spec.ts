/**
 * `GET /staff?search=` and `GET /schools/:schoolId/staff?search=`, paged to
 * the end the way the frontend pages them. The term used to be ignored.
 */
import 'reflect-metadata';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchWriteCommand, DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { StaffService } from '../../microservices/identity/src/staff/staff.service';
import { DynamoDBClientService } from '../../microservices/identity/src/common/services/dynamodb-client.service';
import { createStaffEntity, Staff } from '../../microservices/identity/src/common/entities/staff.entity';
import { names } from './realistic-names';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `identity-staff-search-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-111111111111';
const SCHOOL_A = 'bbbbbbbb-2222-4222-8222-222222222222';
const SCHOOL_B = 'cccccccc-3333-4333-8333-333333333333';
const FE_LIMIT = 20;
const ctx = { tenantId: TENANT, userId: 'op', jwtToken: 'jwt' } as any;

/** The spec's own ground truth: a case-insensitive match on any name part, the full name or the email. */
function staffMatchesSearch(s: Staff, term: string): boolean {
  const norm = (v?: string) => (v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  return [`${s.firstName} ${s.middleName ?? ''} ${s.lastSurname}`, `${s.firstName} ${s.lastSurname}`, s.email]
    .some((c) => norm(c).includes(norm(term)));
}

type Page = { items: Array<{ staffId: string }>; lastEvaluatedKey?: string; hasMore: boolean };

describe('identity staff search (DynamoDB Local)', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let ddb: DynamoDBClientService;
  const all: Staff[] = [];

  const service = () => new StaffService(ddb, {} as any, {} as any, {} as any, {} as any, {} as any);

  async function pageAll(fetch: (cursor?: string) => Promise<Page>) {
    const got: string[] = [];
    let cursor: string | undefined;
    for (let requests = 1; requests <= 500; requests++) {
      const res = await fetch(cursor);
      got.push(...res.items.map((s) => s.staffId));
      if (res.hasMore) expect(res.lastEvaluatedKey).toBeDefined();
      if (!res.hasMore) return got;
      cursor = res.lastEvaluatedKey;
    }
    throw new Error('paging did not terminate');
  }

  const truth = (pred: (s: Staff) => boolean) => all.filter(pred).map((s) => s.staffId).sort();

  beforeAll(async () => {
    raw = new DynamoDBClient({ endpoint: ENDPOINT, region: 'us-east-1', credentials: { accessKeyId: 't', secretAccessKey: 't' } });
    await raw.send(new CreateTableCommand({
      TableName: TABLE, BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'tenantId', KeyType: 'HASH' }, { AttributeName: 'entityKey', KeyType: 'RANGE' }],
      AttributeDefinitions: ['tenantId', 'entityKey', 'gsi1pk', 'gsi1sk'].map((a) => ({ AttributeName: a, AttributeType: 'S' })),
      GlobalSecondaryIndexes: [{
        IndexName: 'GSI1',
        KeySchema: [{ AttributeName: 'gsi1pk', KeyType: 'HASH' }, { AttributeName: 'gsi1sk', KeyType: 'RANGE' }],
        Projection: { ProjectionType: 'ALL' },
      }],
    }));
    doc = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
    process.env.TABLE_NAME = TABLE;
    ddb = new DynamoDBClientService();
    jest.spyOn(ddb, 'getClient').mockResolvedValue(doc as any);

    // Rows 200 and 401 are the ones a 200-row read used to drop (it reads
    // one extra row and resumed after it); make them search matches.
    names(600, 6).forEach(({ first, last: seeded }, i) => {
      const last = i === 200 || i === 401 ? 'Neupane' : seeded;
      const schoolId = i % 3 === 0 ? SCHOOL_B : SCHOOL_A;
      all.push(createStaffEntity(TENANT, `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, {
        staffUniqueId: `EMP-${i}`, firstName: first, lastSurname: last,
        email: `${first.toLowerCase()}.${i}@school.example.test`,
        primarySchoolId: schoolId, schoolAssignments: [], role: 'teacher',
        employmentType: 'full_time', employmentStatus: 'active', hireDate: '2025-04-01', status: 'active',
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', createdBy: 's', updatedBy: 's', version: 1,
      } as any));
    });
    for (let i = 0; i < all.length; i += 25) {
      await doc.send(new BatchWriteCommand({
        RequestItems: { [TABLE]: all.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })) },
      }));
    }
  }, 120000);

  afterAll(async () => {
    await raw.send(new DeleteTableCommand({ TableName: TABLE })).catch(() => undefined);
    raw.destroy();
  });

  it.each(['thapa', 'THAPA', 'Sita', 'sh', 'ram gurung', 'yogesh.'])(
    'tenant-wide, filtered to a school (the People › Staff call): "%s" paged to the end',
    async (term) => {
      const expected = truth((s) => s.primarySchoolId === SCHOOL_A && staffMatchesSearch(s, term.toLowerCase()));
      expect(expected.length).toBeGreaterThan(0);
      const got = await pageAll((cursor) =>
        service().listStaff(ctx, { schoolId: SCHOOL_A, search: term, limit: FE_LIMIT, cursor } as any));
      expect(got.length).toBe(new Set(got).size);
      expect([...got].sort()).toEqual(expected);
    },
  );

  it('tenant-wide, filtered to a school, no search: every staff member exactly once', async () => {
    const expected = truth((s) => s.primarySchoolId === SCHOOL_A);
    const got = await pageAll((cursor) => service().listStaff(ctx, { schoolId: SCHOOL_A, limit: FE_LIMIT, cursor } as any));
    expect(got.length).toBe(new Set(got).size);
    expect([...got].sort()).toEqual(expected);
  });

  it('tenant-wide, no filter, no search: every staff member exactly once', async () => {
    const got = await pageAll((cursor) => service().listStaff(ctx, { limit: FE_LIMIT, cursor } as any));
    expect([...got].sort()).toEqual(truth(() => true));
  });

  it.each(['thapa', 'neupane'])('tenant-wide across schools: "%s" every match exactly once', async (term) => {
    const expected = truth((s) => staffMatchesSearch(s, term));
    const got = await pageAll((cursor) => service().listStaff(ctx, { search: term, limit: FE_LIMIT, cursor } as any));
    expect([...got].sort()).toEqual(expected);
  });

  it.each(['gurung', 'Rai', 'anita'])('school-scoped: "%s" paged to the end', async (term) => {
    const expected = truth((s) => s.primarySchoolId === SCHOOL_B && staffMatchesSearch(s, term.toLowerCase()));
    const got = await pageAll((cursor) =>
      service().listStaffBySchool(SCHOOL_B, ctx, { search: term, limit: FE_LIMIT, cursor } as any));
    expect(got.length).toBe(new Set(got).size);
    expect([...got].sort()).toEqual(expected);
  });

  it('the search narrows the list', async () => {
    const unfiltered = await service().listStaff(ctx, { schoolId: SCHOOL_A, limit: FE_LIMIT } as any);
    const searched = await service().listStaff(ctx, { schoolId: SCHOOL_A, search: 'thapa', limit: FE_LIMIT } as any);
    expect(searched.items.every((s: any) => /thapa/i.test(`${s.firstName} ${s.lastSurname}`))).toBe(true);
    expect(searched.items.map((s) => s.staffId)).not.toEqual(unfiltered.items.map((s) => s.staffId));
  });

  it('a search with no match is bounded per request', async () => {
    const spy = jest.spyOn(ddb, 'query');
    const got = await pageAll((cursor) => service().listStaff(ctx, { search: 'zzz-none', limit: FE_LIMIT, cursor } as any));
    expect(got).toEqual([]);
    expect(spy.mock.calls.length).toBeLessThanOrEqual(25);
    spy.mockRestore();
  });
});
