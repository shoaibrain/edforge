/**
 * Staff names for messaging: name and role only, for named ids that are
 * current staff at the school, to anyone with an active role there.
 */
import { StaffNamesService, STAFF_NAMES_MAX_IDS } from './staff-names.service';

const T = 'tenant-a';
const SCHOOL = 'school-1';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [TEACHER, MOVED_IN, LEFT, ELSEWHERE, ARCHIVED, ENDED_HERE, INACTIVE] = [1, 2, 3, 4, 5, 6, 7].map(id);

const staff = (staffId: string, over: Record<string, unknown> = {}) => ({
  tenantId: T, entityKey: `STAFF#${staffId}`, entityType: 'STAFF', staffId, firstName: 'Ben', lastSurname: 'Lee',
  email: 'someone@example.test', phone: '000', role: 'teacher', employmentStatus: 'active', status: 'active',
  primarySchoolId: SCHOOL, schoolAssignments: [], ...over,
});
const ROWS: Record<string, unknown> = {
  [TEACHER]: staff(TEACHER),
  [MOVED_IN]: staff(MOVED_IN, { firstName: 'Ruth', primarySchoolId: 'school-2', role: 'principal', schoolAssignments: [{ schoolId: SCHOOL, role: 'counselor', isPrimary: false, beginDate: '2026-01-01' }] }),
  [LEFT]: staff(LEFT, { employmentStatus: 'resigned' }),
  [ELSEWHERE]: staff(ELSEWHERE, { primarySchoolId: 'school-2' }),
  [ARCHIVED]: staff(ARCHIVED, { archivedAt: '2026-11-01T00:00:00.000Z' }),
  [ENDED_HERE]: staff(ENDED_HERE, { primarySchoolId: 'school-2', schoolAssignments: [{ schoolId: SCHOOL, role: 'teacher', isPrimary: false, beginDate: '2025-01-01', endDate: '2026-06-01' }] }),
  [INACTIVE]: staff(INACTIVE, { status: 'inactive' }),
};

const ctx = (over: Record<string, unknown> = {}) => ({ tenantId: T, userId: 'parent-1', jwtToken: 'jwt', globalRole: 'TenantUser', ...over }) as never;

function build(memberOf: string[] = [SCHOOL]) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    batchGetItems: jest.fn(async (_c: unknown, keys: Array<{ entityKey: string }>) => keys.map((k) => ROWS[k.entityKey.slice('STAFF#'.length)]).filter(Boolean)),
  };
  const scope = { memberSchools: jest.fn().mockResolvedValue(new Set(memberOf)) };
  return { svc: new StaffNamesService(ddb as never, scope as never), ddb, scope };
}

describe('StaffNamesService', () => {
  const env = process.env.CORE_FLAGS_JSON;
  beforeEach(() => { process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { [`acadStaffNamesRead@tenant:${T}`]: 'on' } }); });
  afterAll(() => { process.env.CORE_FLAGS_JSON = env; });

  it('is 404 while the switch is off', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: {} });
    const { svc, ddb } = build();
    await expect(svc.names(SCHOOL, TEACHER, ctx())).rejects.toMatchObject({ response: { code: 'STAFF_NAMES_DISABLED' }, status: 404 });
    expect(ddb.batchGetItems).not.toHaveBeenCalled();
  });

  it('answers name and role only, in the order asked, for current staff at the school', async () => {
    const { svc } = build();
    const out = await svc.names(SCHOOL, [MOVED_IN, TEACHER].join(','), ctx());
    expect(out).toEqual({ items: [
      { staffId: MOVED_IN, name: 'Ruth Lee', role: 'counselor' },
      { staffId: TEACHER, name: 'Ben Lee', role: 'teacher' },
    ] });
    for (const item of out.items) expect(Object.keys(item).sort()).toEqual(['name', 'role', 'staffId']);
  });

  it('leaves out anyone who is not current staff at the school, and unknown ids', async () => {
    const { svc } = build();
    const out = await svc.names(SCHOOL, [LEFT, ELSEWHERE, ARCHIVED, ENDED_HERE, INACTIVE, id(99), TEACHER].join(','), ctx());
    expect(out.items.map((i) => i.staffId)).toEqual([TEACHER]);
  });

  it('refuses a caller with no role at the school, families included', async () => {
    const { svc, ddb } = build(['school-2']);
    await expect(svc.names(SCHOOL, TEACHER, ctx())).rejects.toMatchObject({ response: { code: 'STAFF_NAMES_SCHOOL_SCOPE' }, status: 403 });
    expect(ddb.batchGetItems).not.toHaveBeenCalled();
  });

  it('lets TenantAdmin ask without a school role', async () => {
    const { svc, scope } = build([]);
    await expect(svc.names(SCHOOL, TEACHER, ctx({ globalRole: 'TenantAdmin' }))).resolves.toEqual({ items: [{ staffId: TEACHER, name: 'Ben Lee', role: 'teacher' }] });
    expect(scope.memberSchools).not.toHaveBeenCalled();
  });

  it('reads with the caller\'s own token and asks once per id', async () => {
    const { svc, ddb } = build();
    await svc.names(SCHOOL, [`${TEACHER},${TEACHER}`, MOVED_IN], ctx());
    expect(ddb.getClient).toHaveBeenCalledWith(T, 'jwt');
    expect(ddb.batchGetItems.mock.calls[0][1]).toEqual([{ tenantId: T, entityKey: `STAFF#${TEACHER}` }, { tenantId: T, entityKey: `STAFF#${MOVED_IN}` }]);
  });

  it.each([
    ['no ids', undefined],
    ['an empty list', ' , '],
    ['an id that is not a staff id', 'not-an-id'],
    ['more than the cap', Array.from({ length: STAFF_NAMES_MAX_IDS + 1 }, (_, i) => id(i + 100)).join(',')],
  ])('is 400 for %s', async (_name, ids) => {
    const { svc } = build();
    await expect(svc.names(SCHOOL, ids, ctx())).rejects.toMatchObject({ response: { code: 'STAFF_NAMES_IDS_INVALID' }, status: 400 });
  });

  it('takes exactly the cap', async () => {
    const { svc } = build();
    const ids = Array.from({ length: STAFF_NAMES_MAX_IDS }, (_, i) => id(i + 100)).join(',');
    await expect(svc.names(SCHOOL, ids, ctx())).resolves.toEqual({ items: [] });
  });
});

describe('StaffReadScopeService.memberSchools', () => {
  it('counts every active, unexpired role, Parent and Student included', async () => {
    const { StaffReadScopeService } = await import('../common/services/staff-read-scope.service');
    const query = jest.fn().mockResolvedValue({ items: [
      { schoolId: 's-parent', role: 'Parent' },
      { schoolId: 's-student', role: 'Student' },
      { schoolId: 's-expired', role: 'Parent', expiresAt: '2000-01-01T00:00:00.000Z' },
    ] });
    const scope = new StaffReadScopeService({ getClient: jest.fn().mockResolvedValue({}), query } as never);
    expect([...(await scope.memberSchools(ctx()))].sort()).toEqual(['s-parent', 's-student']);
    expect(query.mock.calls[0][2]).toBe('USER#parent-1#ROLE#');
  });
});
