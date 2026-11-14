/**
 * `GET /staff?search=` and `GET /schools/:schoolId/staff?search=` accepted the
 * term (StaffFilterDtoZ) and ignored it, so the People › Staff search box
 * returned the unfiltered list. Both lists also lost or stopped short of rows
 * at page boundaries. Behavioural only: these tests import nothing the old
 * service lacked, so they fail on its results, not at compile.
 */
import { BadRequestException } from '@nestjs/common';
import { StaffService } from './staff.service';

const ctx = { tenantId: 'tenant-a', userId: 'u', jwtToken: 'jwt' } as any;
const SCHOOL_PK = 'TENANT#tenant-a#SCHOOL#s1';

const staff = (id: string, first: string, last: string, email: string, middle?: string) => ({
  tenantId: 'tenant-a', entityKey: `STAFF#${id}`, entityType: 'STAFF', staffId: id,
  gsi1pk: SCHOOL_PK, gsi1sk: `STAFF#${id}`,
  firstName: first, middleName: middle, lastSurname: last, email, staffUniqueId: id,
  role: 'teacher', employmentStatus: 'active', primarySchoolId: 's1', schoolAssignments: [],
});

const SITA = staff('a', 'Sita', 'Thapa', 'sita.t@example.test', 'Kumari');
const RAM = staff('b', 'Ram', 'Gurung', 'rgurung@example.test');
const HARI = staff('c', 'Hari', 'Thapa', 'hari@example.test');

function build() {
  const query = jest.fn();
  const queryGSI = jest.fn();
  const dynamoDBClient: any = { getClient: jest.fn().mockResolvedValue({}), query, queryGSI };
  const svc = new StaffService(dynamoDBClient, {} as any, {} as any, {} as any, {} as any, {} as any);
  return { svc, query, queryGSI };
}

const key = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64');
const decode = (c?: string) => (c ? JSON.parse(Buffer.from(c, 'base64').toString()) : undefined);
const ids = (r: { items: Array<{ staffId: string }> }) => r.items.map((s) => s.staffId);

describe('StaffService list search', () => {
  it.each([
    ['first name, any case', 'SITA', ['a']],
    ['surname', 'thapa', ['a', 'c']],
    ['first name and surname, with a middle name on record', 'sita thapa', ['a']],
    ['the whole name, padded', '  Sita  Kumari Thapa ', ['a']],
    ['email', 'rgurung@', ['b']],
    ['nothing', 'yogesh', []],
  ])('tenant-wide: matches on %s', async (_c, search, expected) => {
    const { svc, query } = build();
    query.mockResolvedValueOnce({ items: [SITA, RAM, HARI], hasMore: false });
    expect(ids(await svc.listStaff(ctx, { search, limit: 20 } as any))).toEqual(expected);
  });

  it('tenant-wide: resumes after the last row returned', async () => {
    const { svc, query } = build();
    query.mockResolvedValueOnce({ items: [SITA, RAM, HARI], hasMore: false });

    const res = await svc.listStaff(ctx, { search: 'thapa', limit: 1 } as any);

    expect(ids(res)).toEqual(['a']);
    expect(res.hasMore).toBe(true);
    expect(decode(res.lastEvaluatedKey)).toEqual({ tenantId: 'tenant-a', entityKey: 'STAFF#a' });
  });

  it('school-scoped: reads on past a page without matches and stops at the end of the index', async () => {
    const { svc, queryGSI } = build();
    queryGSI
      .mockResolvedValueOnce({ items: [RAM], hasMore: true, lastEvaluatedKey: key({ tenantId: 'tenant-a', gsi1pk: SCHOOL_PK, gsi1sk: 'STAFF#b', entityKey: 'STAFF#b' }) })
      .mockResolvedValueOnce({ items: [HARI, SITA], hasMore: false });

    const res = await svc.listStaffBySchool('s1', ctx, { search: 'thapa', limit: 20 } as any);

    expect(queryGSI).toHaveBeenCalledTimes(2);
    expect(ids(res)).toEqual(['c', 'a']);
    expect(res.hasMore).toBe(false);
    expect(res.lastEvaluatedKey).toBeUndefined();
  });

  it('school-scoped: the cursor holds the table and GSI1 keys of the last row returned', async () => {
    const { svc, queryGSI } = build();
    queryGSI.mockResolvedValueOnce({ items: [HARI, SITA], hasMore: false });

    const res = await svc.listStaffBySchool('s1', ctx, { search: 'thapa', limit: 1 } as any);

    expect(res.hasMore).toBe(true);
    expect(decode(res.lastEvaluatedKey)).toEqual({
      tenantId: 'tenant-a', entityKey: 'STAFF#c', gsi1pk: SCHOOL_PK, gsi1sk: 'STAFF#c',
    });
  });

  it('without a term, tenant-wide: a trimmed read resumes after the last row returned', async () => {
    const { svc, query } = build();
    query.mockResolvedValueOnce({ items: [SITA, RAM], hasMore: true, lastEvaluatedKey: key({ tenantId: 'tenant-a', entityKey: 'STAFF#c' }) });

    const res = await svc.listStaff(ctx, { limit: 2 } as any);

    expect(res.hasMore).toBe(true);
    expect(decode(res.lastEvaluatedKey)).toEqual({ tenantId: 'tenant-a', entityKey: 'STAFF#b' });
  });

  it('without a term, a filtered read that came back empty reads on instead of returning an empty page', async () => {
    const { svc, query } = build();
    query
      .mockResolvedValueOnce({ items: [], hasMore: false, lastEvaluatedKey: key({ tenantId: 'tenant-a', entityKey: 'STAFF#0' }) })
      .mockResolvedValueOnce({ items: [SITA, RAM], hasMore: false });

    const res = await svc.listStaff(ctx, { schoolId: '11111111-1111-4111-8111-111111111111', limit: 20 } as any);

    expect(query).toHaveBeenCalledTimes(2);
    expect(ids(res)).toEqual(['a', 'b']);
    expect(res.hasMore).toBe(false);
  });

  it.each([
    ['malformed', 'not-a-cursor'],
    ['for another tenant', key({ tenantId: 'tenant-b', entityKey: 'STAFF#a' })],
  ])('a %s cursor is a 400', async (_c, cursor) => {
    const { svc } = build();
    await expect(svc.listStaff(ctx, { search: 'thapa', limit: 20, cursor } as any)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a cursor for another school is a 400 on the school list', async () => {
    const { svc } = build();
    const cursor = key({ tenantId: 'tenant-a', entityKey: 'STAFF#a', gsi1pk: 'TENANT#tenant-a#SCHOOL#s2', gsi1sk: 'STAFF#a' });
    await expect(svc.listStaffBySchool('s1', ctx, { limit: 20, cursor } as any)).rejects.toBeInstanceOf(BadRequestException);
  });
});
