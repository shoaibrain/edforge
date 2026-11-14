/**
 * `GET /staff?search=` and `GET /schools/:schoolId/staff?search=` accepted the
 * term (StaffFilterDtoZ) and ignored it, so the People › Staff search box
 * returned the unfiltered list.
 */
import { StaffService, staffMatchesSearch } from './staff.service';

const ctx = { tenantId: 'tenant-a', userId: 'u', jwtToken: 'jwt' } as any;

const staff = (id: string, first: string, last: string, email: string, middle?: string) => ({
  tenantId: 'tenant-a', entityKey: `STAFF#${id}`, entityType: 'STAFF', staffId: id,
  gsi1pk: 'TENANT#tenant-a#SCHOOL#s1', gsi1sk: `STAFF#${id}`,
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

describe('staffMatchesSearch', () => {
  it.each([
    ['first name, any case', 'sita'],
    ['surname', 'thapa'],
    ['first name and surname, with a middle name on record', 'sita thapa'],
    ['the whole name', 'sita kumari thapa'],
    ['email', 'sita.t@'],
  ])('matches on %s', (_c, term) => {
    expect(staffMatchesSearch(SITA as any, term)).toBe(true);
  });

  it('does not match an unrelated name or throw on a missing middle name', () => {
    expect(staffMatchesSearch(RAM as any, 'thapa')).toBe(false);
    expect(staffMatchesSearch({ ...RAM, email: undefined } as any, 'gurung')).toBe(true);
  });
});

describe('StaffService list search', () => {
  it('tenant-wide: applies the term case-insensitively and resumes after the last row returned', async () => {
    const { svc, query } = build();
    query.mockResolvedValueOnce({ items: [SITA, RAM, HARI], hasMore: true, lastEvaluatedKey: key({ next: 1 }) });

    const res = await svc.listStaff(ctx, { search: '  THAPA ', limit: 1 } as any);

    expect(res.items.map((s) => s.staffId)).toEqual(['a']);
    expect(res.hasMore).toBe(true);
    expect(decode(res.lastEvaluatedKey)).toEqual({ tenantId: 'tenant-a', entityKey: 'STAFF#a' });
  });

  it('school-scoped: reads on past a page without matches and stops at the end of the index', async () => {
    const { svc, queryGSI } = build();
    queryGSI
      .mockResolvedValueOnce({ items: [RAM], hasMore: true, lastEvaluatedKey: key({ next: 1 }) })
      .mockResolvedValueOnce({ items: [HARI, SITA], hasMore: false });

    const res = await svc.listStaffBySchool('s1', ctx, { search: 'thapa', limit: 20 } as any);

    expect(queryGSI).toHaveBeenCalledTimes(2);
    expect(queryGSI.mock.calls[1][9]).toEqual({ next: 1 });
    expect(res.items.map((s) => s.staffId)).toEqual(['c', 'a']);
    expect(res.hasMore).toBe(false);
    expect(res.lastEvaluatedKey).toBeUndefined();
  });

  it('school-scoped: the cursor holds the table and GSI1 keys of the last row returned', async () => {
    const { svc, queryGSI } = build();
    queryGSI.mockResolvedValueOnce({ items: [HARI, SITA], hasMore: false });

    const res = await svc.listStaffBySchool('s1', ctx, { search: 'thapa', limit: 1 } as any);

    expect(res.hasMore).toBe(true);
    expect(decode(res.lastEvaluatedKey)).toEqual({
      tenantId: 'tenant-a', entityKey: 'STAFF#c', gsi1pk: 'TENANT#tenant-a#SCHOOL#s1', gsi1sk: 'STAFF#c',
    });
  });

  it('without a term, tenant-wide: a trimmed read resumes after the last row returned', async () => {
    const { svc, query } = build();
    query.mockResolvedValueOnce({ items: [SITA, RAM], hasMore: true, lastEvaluatedKey: key({ tenantId: 'tenant-a', entityKey: 'STAFF#c' }) });

    const res = await svc.listStaff(ctx, { limit: 2 } as any);

    expect(res.hasMore).toBe(true);
    expect(decode(res.lastEvaluatedKey)).toEqual({ tenantId: 'tenant-a', entityKey: 'STAFF#b' });
  });

  it('without a term, still one read of `limit` rows', async () => {
    const { svc, query } = build();
    query.mockResolvedValueOnce({ items: [SITA, RAM], hasMore: false });

    const res = await svc.listStaff(ctx, { limit: 20 } as any);

    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][6]).toBe(20);
    expect(res.items).toHaveLength(2);
  });
});
