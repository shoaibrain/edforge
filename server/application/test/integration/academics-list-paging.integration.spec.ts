/**
 * Academics student search and enrollment lists, paged to the end the way
 * the frontend pages them (follow `lastEvaluatedKey` while `hasMore`).
 *
 * The search used to return the read's LastEvaluatedKey after trimming the
 * matches to `limit`, so every match past `limit` on that read was skipped
 * ("thapa" came back 62 of 69 on this roster). The section-scoped (teacher)
 * student and enrollment lists over-read and sliced the same way.
 */
import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchWriteCommand, DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';
import { StudentsService } from '../../microservices/academics/src/students/students.service';
import { studentMatchesSearch } from '../../microservices/academics/src/students/student-search';
import { EnrollmentService } from '../../microservices/academics/src/enrollment/enrollment.service';
import { DynamoDBClientService } from '../../microservices/academics/src/common/services/dynamodb-client.service';
import { createStudentEntity, Student } from '../../microservices/academics/src/common/entities/student.entity';
import { createEnrollmentEntity } from '../../microservices/academics/src/common/entities/enrollment.entity';
import { names } from './realistic-names';

const ENDPOINT = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';
const TABLE = `academics-list-paging-${Date.now()}`;
const TENANT = 'aaaaaaaa-1111-4111-8111-111111111111';
const SCHOOL = 'bbbbbbbb-2222-4222-8222-222222222222';
const BIG_SCHOOL = 'cccccccc-3333-4333-8333-333333333333';
const MID_SCHOOL = 'dddddddd-4444-4444-8444-444444444444';
const END_SCHOOL = 'eeeeeeee-5555-4555-8555-555555555555';
const YEAR = 'ffffffff-6666-4666-8666-666666666666';
const FE_LIMIT = 20;
const ctx = { tenantId: TENANT, userId: 'op', role: 'TenantAdmin', jwtToken: 'jwt' } as any;

type Page = { items: any[]; lastEvaluatedKey?: string; hasMore: boolean };

describe('academics list paging (DynamoDB Local)', () => {
  let raw: DynamoDBClient;
  let doc: DynamoDBDocumentClient;
  let ddb: DynamoDBClientService;
  let scope: any = { type: 'school' };
  const roster: Student[] = [];

  const dataScope: any = {
    resolveScope: jest.fn(async () => scope),
    filterByStudentScope: (s: any, items: any[]) =>
      s.type === 'school' ? items : items.filter((i) => (s.studentIds ?? []).includes(i.studentId)),
  };
  const students = () => new (StudentsService as any)(ddb, {}, {}, {}, dataScope, {}, {}, {}, {}) as StudentsService;
  const enrollments = () => new (EnrollmentService as any)(ddb, {}, dataScope, {}, {}) as EnrollmentService;

  async function put(rows: Record<string, unknown>[]) {
    for (let i = 0; i < rows.length; i += 25) {
      await doc.send(new BatchWriteCommand({
        RequestItems: { [TABLE]: rows.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })) },
      }));
    }
  }

  function student(schoolId: string, first: string, last: string, i: number): Student {
    return createStudentEntity(TENANT, randomUUID(), schoolId, {
      schoolId, firstName: first, lastName: last, studentNumber: `SN-${i}`, status: 'active',
      currentGradeLevel: String((i % 10) + 1), dateOfBirth: '2015-01-01', gender: 'F',
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', createdBy: 's', updatedBy: 's', version: 1,
    } as any);
  }

  async function seed(schoolId: string, people: Array<{ first: string; last: string }>): Promise<Student[]> {
    const rows = people.map(({ first, last }, i) => student(schoolId, first, last, i));
    await put(rows as any);
    return rows;
  }

  async function pageAll(fetch: (cursor?: string) => Promise<Page>) {
    const got: string[] = [];
    let cursor: string | undefined;
    for (let requests = 1; requests <= 500; requests++) {
      const res = await fetch(cursor);
      got.push(...res.items.map((s) => s.studentId));
      if (res.hasMore) expect(res.lastEvaluatedKey).toBeDefined();
      if (!res.hasMore) return got;
      cursor = res.lastEvaluatedKey;
    }
    throw new Error('paging did not terminate');
  }

  const searchAll = (schoolId: string, search?: string) =>
    pageAll((cursor) => students().listStudents(schoolId, ctx, FE_LIMIT, cursor, search ? { search } : undefined));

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

    roster.push(...(await seed(SCHOOL, names(700, 71))));
    await seed(BIG_SCHOOL, names(2500, 2500).map((n) => ({ ...n, first: n.first === 'Yogesh' ? 'Sita' : n.first })));
    // 30 matches that overflow the limit part-way through a read the index
    // continues past, whether the read is 20 rows or 200.
    await seed(MID_SCHOOL, [
      ...Array.from({ length: 5 }, () => ({ first: 'Anil', last: 'Adhikari' })),
      ...Array.from({ length: 30 }, () => ({ first: 'Ram', last: 'Bhandari' })),
      ...Array.from({ length: 200 }, () => ({ first: 'Sita', last: 'Thapa' })),
    ]);
    // 30 matches that overflow the limit on the final read of the index,
    // whether the read is 20 rows or 200.
    await seed(END_SCHOOL, [
      ...Array.from({ length: 205 }, () => ({ first: 'Sita', last: 'Acharya' })),
      ...Array.from({ length: 30 }, () => ({ first: 'Ram', last: 'Yadav' })),
    ]);

    await put(roster.map((s, i) => createEnrollmentEntity(TENANT, randomUUID(), s.studentId, SCHOOL, YEAR, {
      gradeLevel: String((i % 10) + 1), status: 'enrolled', studentName: `${s.firstName} ${s.lastName}`,
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', createdBy: 's', updatedBy: 's', version: 1,
    } as any)) as any);
  }, 300000);

  afterAll(async () => {
    await raw.send(new DeleteTableCommand({ TableName: TABLE })).catch(() => undefined);
    raw.destroy();
  });

  afterEach(() => {
    scope = { type: 'school' };
  });

  it.each(['thapa', 'rai', 'sh', 'ram', 'gurung', 'kumar', 'sita'])(
    'search "%s" paged to the end returns every match exactly once',
    async (term) => {
      const truth = roster.filter((s) => studentMatchesSearch(s, term)).map((s) => s.studentId).sort();
      const got = await searchAll(SCHOOL, term);
      expect(got.length).toBe(new Set(got).size);
      expect([...got].sort()).toEqual(truth);
    },
  );

  it('thapa: the 69 on this roster span several pages', async () => {
    const got = await searchAll(SCHOOL, 'thapa');
    expect(got).toHaveLength(69);
  });

  it('page boundary: the limit fills part-way through a read that the index continues past', async () => {
    const first = await students().listStudents(MID_SCHOOL, ctx, FE_LIMIT, undefined, { search: 'bhandari' });
    expect(first.items).toHaveLength(20);
    expect(first.hasMore).toBe(true);
    const got = await searchAll(MID_SCHOOL, 'bhandari');
    expect(new Set(got).size).toBe(30);
    expect(got).toHaveLength(30);
  });

  it('page boundary: the limit fills part-way through the final read of the index', async () => {
    const first = await students().listStudents(END_SCHOOL, ctx, FE_LIMIT, undefined, { search: 'yadav' });
    expect(first.items).toHaveLength(20);
    expect(first.hasMore).toBe(true);
    expect(first.lastEvaluatedKey).toBeDefined();
    const second = await students().listStudents(END_SCHOOL, ctx, FE_LIMIT, first.lastEvaluatedKey, { search: 'yadav' });
    expect(second.items).toHaveLength(10);
    expect(second.hasMore).toBe(false);
    expect(new Set([...first.items, ...second.items].map((s) => s.studentId)).size).toBe(30);
  });

  it('a search with no match on a 2,500-student school ends in one bounded request', async () => {
    const spy = jest.spyOn(ddb, 'queryGSI');
    const first = await students().listStudents(BIG_SCHOOL, ctx, FE_LIMIT, undefined, { search: 'yogesh' });
    expect(spy.mock.calls.length).toBeLessThanOrEqual(25);
    expect(first.items).toEqual([]);
    expect(first.hasMore).toBe(false);
    spy.mockRestore();
  });

  it('a late-alphabet surname on a 2,500-student school fills its first page', async () => {
    const first = await students().listStudents(BIG_SCHOOL, ctx, FE_LIMIT, undefined, { search: 'yadav' });
    expect(first.items.length).toBeGreaterThan(0);
  });

  it('a malformed or foreign cursor is a 400', async () => {
    await expect(students().listStudents(SCHOOL, ctx, FE_LIMIT, 'not-a-cursor', { search: 'thapa' }))
      .rejects.toBeInstanceOf(BadRequestException);
    const foreign = Buffer.from(JSON.stringify({ tenantId: 'other-tenant', entityKey: 'x', gsi1pk: 'y', gsi1sk: 'z' })).toString('base64');
    await expect(students().listStudents(SCHOOL, ctx, FE_LIMIT, foreign, { search: 'thapa' }))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it.each([
    ['student (no linked children)', { type: 'student', studentIds: [] }],
    ['section (no students)', { type: 'section', studentIds: [] }],
  ])('an empty %s scope sees nobody, with or without a search', async (_c, empty) => {
    scope = empty;
    expect(await searchAll(SCHOOL, 'thapa')).toEqual([]);
    expect(await searchAll(SCHOOL)).toEqual([]);
    expect(await pageAll((cursor) => enrollments().listEnrollments(SCHOOL, YEAR, ctx, FE_LIMIT, cursor) as any)).toEqual([]);
  });

  it('a parent with one child sees only that child when searching', async () => {
    const child = roster.find((s) => s.lastName === 'Thapa')!;
    scope = { type: 'student', studentIds: [child.studentId] };
    expect(await searchAll(SCHOOL, 'thapa')).toEqual([child.studentId]);
    expect(await searchAll(SCHOOL, 'gurung')).toEqual([]);
    expect(await searchAll(SCHOOL)).toEqual([child.studentId]);
  });

  it('teacher (section) scope without a search returns every in-scope student exactly once', async () => {
    const sectionIds = roster.filter((_, i) => i % 2 === 0).map((s) => s.studentId);
    scope = { type: 'section', studentIds: sectionIds };
    const got = await searchAll(SCHOOL);
    expect(got).toHaveLength(350);
    expect([...got].sort()).toEqual([...sectionIds].sort());
  });

  it('teacher (section) scope with a search returns every in-scope match', async () => {
    const sectionIds = new Set(roster.filter((_, i) => i % 3 === 0).map((s) => s.studentId));
    scope = { type: 'section', studentIds: [...sectionIds] };
    const truth = roster.filter((s) => sectionIds.has(s.studentId) && studentMatchesSearch(s, 'sh')).map((s) => s.studentId);
    const got = await searchAll(SCHOOL, 'sh');
    expect([...got].sort()).toEqual(truth.sort());
  });

  it('student scope pages the linked students with a cursor', async () => {
    const ids = roster.slice(0, 3).map((s) => s.studentId);
    scope = { type: 'student', studentIds: ids };
    const got = await pageAll((cursor) => students().listStudents(SCHOOL, ctx, 2, cursor));
    expect(got).toEqual(ids);
  });

  it('enrollment list, teacher (section) scope: every in-scope enrollment exactly once', async () => {
    const sectionIds = roster.filter((_, i) => i % 2 === 1).map((s) => s.studentId);
    scope = { type: 'section', studentIds: sectionIds };
    const got = await pageAll((cursor) => enrollments().listEnrollments(SCHOOL, YEAR, ctx, FE_LIMIT, cursor) as any);
    expect(got).toHaveLength(350);
    expect([...got].sort()).toEqual([...sectionIds].sort());
  });

  it('enrollment list, school scope: unchanged single-read pages reach every enrollment', async () => {
    const got = await pageAll((cursor) => enrollments().listEnrollments(SCHOOL, YEAR, ctx, 50, cursor) as any);
    expect(new Set(got).size).toBe(700);
  });
});
