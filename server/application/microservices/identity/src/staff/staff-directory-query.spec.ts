/**
 * CORE-7.B06 (UX-11) — a school's staff directory is everyone with an active
 * assignment at the school or the school as primary, less archived records,
 * with employment-status, role and department filters (role and department
 * from the assignment at this school). `GET /staff?schoolId=` is the same
 * directory; the tenant-wide list leaves archived records out and filters by
 * department.
 */
import { StaffService } from './staff.service';

const T = 'tenant-a';
const ctx = { tenantId: T, userId: 'u', jwtToken: 'jwt' } as never;
const SCHOOL = 's1';

const staff = (id: string, last: string, over: Record<string, unknown> = {}) => ({
  tenantId: T, entityKey: `STAFF#${id}`, entityType: 'STAFF', staffId: id, staffUniqueId: id, firstName: 'A', lastSurname: last,
  email: `${id}@example.test`, role: 'teacher', employmentStatus: 'active', primarySchoolId: SCHOOL, schoolAssignments: [], ...over,
});
const assignment = (staffId: string, over: Record<string, unknown> = {}) => ({
  tenantId: T, entityKey: `STAFF#${staffId}#ASSIGN#x`, entityType: 'STAFF_ASSIGNMENT', staffId, schoolId: SCHOOL, role: 'teacher', assignmentStatus: 'active', ...over,
});

const PRIMARY = [
  staff('p1', 'Adhikari'),
  staff('p2', 'Basnet', { employmentStatus: 'terminated' }),
  staff('p3', 'Chhetri', { employmentStatus: 'resigned', archivedAt: '2026-11-01T00:00:00.000Z' }),
  staff('p4', 'Dahal', { departmentId: 'd-science' }),
];
const ELSEWHERE = {
  o1: staff('o1', 'Rai', { primarySchoolId: 's2', role: 'principal' }),
  o2: staff('o2', 'Shrestha', { primarySchoolId: 's2' }),
};
const ASSIGNMENTS = [
  assignment('p1'),
  assignment('o1', { role: 'counselor', departmentId: 'd-guidance' }),
  assignment('o2', { assignmentStatus: 'ended' }),
];

function build() {
  const queryGSI = jest.fn(async (...args: any[]) => ({ items: args[3] === 'ASSIGN#' ? ASSIGNMENTS : PRIMARY, hasMore: false }));
  const batchGetItems = jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) =>
    keys.map((k) => ELSEWHERE[k.entityKey.replace('STAFF#', '') as keyof typeof ELSEWHERE]).filter(Boolean));
  const query = jest.fn().mockResolvedValue({ items: [], hasMore: false });
  const ddb = { getClient: jest.fn().mockResolvedValue({}), queryGSI, batchGetItems, getItem: jest.fn().mockResolvedValue(null), query };
  return { svc: new StaffService(ddb as never, {} as never, {} as never, {} as never, {} as never, {} as never), ddb };
}
const ids = (r: { items: Array<{ staffId: string }> }) => r.items.map((s) => s.staffId);

describe('school staff directory (CORE-7.B06)', () => {
  it('everyone with an active assignment or the school as primary; archived and ended-elsewhere left out', async () => {
    const { svc, ddb } = build();
    expect(ids(await svc.listStaffBySchool(SCHOOL, ctx, { limit: 20 } as never))).toEqual(['p1', 'p2', 'p4', 'o1']);
    expect(ddb.batchGetItems.mock.calls[0][1]).toEqual([{ tenantId: T, entityKey: 'STAFF#o1' }]);
  });

  it.each([
    ['employmentStatus=terminated', { employmentStatus: 'terminated' }, ['p2']],
    ['employmentStatus=active', { employmentStatus: 'active' }, ['p1', 'p4', 'o1']],
    ['role from the assignment at this school', { role: 'counselor' }, ['o1']],
    ['role=principal does not match a principal elsewhere who counsels here', { role: 'principal' }, []],
    ['department from the assignment at this school', { departmentId: 'd-guidance' }, ['o1']],
    ['department from the staff record when there is no assignment row', { departmentId: 'd-science' }, ['p4']],
  ])('filter: %s', async (_n, filter, expected) => {
    const { svc } = build();
    expect(ids(await svc.listStaffBySchool(SCHOOL, ctx, { limit: 20, ...filter } as never))).toEqual(expected);
  });

  it('the school population is shared with the summary: each staff member once, with the assignment here', async () => {
    const { svc } = build();
    const rows = await svc.schoolStaff(SCHOOL, ctx);
    expect(rows.map((r) => [r.staff.staffId, r.assignment?.role])).toEqual([['p1', 'teacher'], ['p2', undefined], ['p4', undefined], ['o1', 'counselor']]);
  });

  it('GET /staff?schoolId= is the school directory', async () => {
    const { svc, ddb } = build();
    expect(ids(await svc.listStaff(ctx, { schoolId: SCHOOL, limit: 20 } as never))).toEqual(['p1', 'p2', 'p4', 'o1']);
    expect(ddb.query).not.toHaveBeenCalled();
  });

  it('the tenant-wide list leaves archived records out and filters by department', async () => {
    const { svc, ddb } = build();
    await svc.listStaff(ctx, { departmentId: 'd-science', limit: 20 } as never);
    const [, , , filter, values] = ddb.query.mock.calls[0];
    expect(filter).toBe('entityType = :entityType AND attribute_not_exists(archivedAt) AND departmentId = :departmentId');
    expect(values).toMatchObject({ ':departmentId': 'd-science' });
  });
});
