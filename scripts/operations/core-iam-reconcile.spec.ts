import * as path from 'path';
import {
  creationPath,
  assertCsvPathOutsideRepo,
  cognitoMember,
  findingToCsv,
  hasFindings,
  linkedUserIdsOutsideTenant,
  parseArgs,
  reconcile,
  summarize,
  type ReconcileInput,
} from './core-iam-reconcile';

const T = 'tenant-1';
const base = (over: Partial<ReconcileInput> = {}): ReconcileInput => ({
  tenantId: T,
  users: [],
  roles: [],
  staff: [],
  students: [],
  now: new Date('2026-11-16T00:00:00Z'),
  ...over,
});
const codes = (i: ReconcileInput) => reconcile(i).findings.map((f) => f.code).sort();

describe('core-iam-reconcile checks', () => {
  it('clean data has no findings', () => {
    const res = reconcile(base({
      users: [{ userId: 'u1', status: 'active', lastLoginAt: '2026-11-01', staffId: 's1' }, { userId: 'p1', status: 'active' }],
      staff: [{ staffId: 's1', userId: 'u1', employmentStatus: 'active' }],
      roles: [{ userId: 'u1', schoolId: 'A', role: 'Teacher' }, { userId: 'p1', schoolId: 'A', role: 'Parent' }],
      students: [{ studentId: 'st1', primarySchoolId: 'A', guardians: [{ guardianId: 'g1', hasPortalAccess: true, userId: 'p1' }] }],
      cognitoMembers: [{ sub: 'u1', enabled: true }, { sub: 'p1', enabled: true }],
    }));
    expect(res.findings).toEqual([]);
    expect(hasFindings(res)).toBe(false);
  });

  it('R1: group member without a USER row, and USER row not in the group', () => {
    expect(codes(base({
      users: [{ userId: 'u1', status: 'active' }],
      cognitoMembers: [{ sub: 'u2', enabled: true }],
    }))).toEqual(['R1_GROUP_MEMBER_WITHOUT_USER', 'R1_USER_NOT_IN_GROUP']);
  });

  it('R1 is skipped (not silently clean) without the pool', () => {
    const res = reconcile(base({ users: [{ userId: 'u1' }] }));
    expect(res.skipped).toEqual(['R1 (no --user-pool-id)', 'R8 (assignment rows not loaded)']);
  });

  it('R2: pending after sign-in (LC-10); pending without sign-in is fine', () => {
    expect(codes(base({
      users: [
        { userId: 'u1', status: 'pending', lastLoginAt: '2026-11-13' },
        { userId: 'u2', status: 'pending' },
      ],
    }))).toEqual(['R2_PENDING_AFTER_SIGN_IN']);
  });

  it('R3: a live role row for ended-employment staff; inactive or expired rows are fine', () => {
    const res = reconcile(base({
      users: [{ userId: 'u1', status: 'inactive', staffId: 's1' }],
      staff: [{ staffId: 's1', userId: 'u1', employmentStatus: 'terminated' }],
      roles: [
        { userId: 'u1', schoolId: 'A', role: 'Principal', isActive: true },
        { userId: 'u1', schoolId: 'B', role: 'Teacher', isActive: false },
        { userId: 'u1', schoolId: 'C', role: 'Teacher', expiresAt: '2026-01-01' },
      ],
    }));
    expect(res.findings.filter((f) => f.code === 'R3_ACTIVE_ROLE_ENDED_STAFF').map((f) => f.schoolId)).toEqual(['A']);
  });

  it.each(['terminated', 'resigned', 'retired'])('R3 treats %s as ended employment', (status) => {
    expect(codes(base({
      users: [{ userId: 'u1', status: 'inactive', staffId: 's1' }],
      staff: [{ staffId: 's1', userId: 'u1', employmentStatus: status }],
      roles: [{ userId: 'u1', schoolId: 'A' }],
    }))).toContain('R3_ACTIVE_ROLE_ENDED_STAFF');
  });

  it('R6: uses Cognito Enabled when the pool was read', () => {
    const input = base({
      users: [{ userId: 'u1', status: 'pending', staffId: 's1' }],
      staff: [{ staffId: 's1', userId: 'u1', employmentStatus: 'terminated' }],
    });
    expect(codes({ ...input, cognitoMembers: [{ sub: 'u1', enabled: false }] })).not.toContain('R6_ENDED_STAFF_LOGIN_ENABLED');
    const f = reconcile({ ...input, cognitoMembers: [{ sub: 'u1', enabled: true }] }).findings.find((x) => x.code === 'R6_ENDED_STAFF_LOGIN_ENABLED');
    expect(f?.detail).toBe('cognito');
  });

  it('R6: falls back to the USER status without the pool', () => {
    const mk = (status: string) => base({
      users: [{ userId: 'u1', status, staffId: 's1' }],
      staff: [{ staffId: 's1', userId: 'u1', employmentStatus: 'resigned' }],
    });
    expect(codes(mk('pending'))).toContain('R6_ENDED_STAFF_LOGIN_ENABLED');
    expect(codes(mk('suspended'))).not.toContain('R6_ENDED_STAFF_LOGIN_ENABLED');
  });

  it('R4: every direction of a broken staff↔user link, and one user backing two staff', () => {
    const res = reconcile(base({
      users: [
        { userId: 'u1', staffId: 's1' },
        { userId: 'u2', staffId: 's-missing' },
        { userId: 'u3', staffId: 's3' },
      ],
      staff: [
        { staffId: 's1', userId: 'u1' },
        { staffId: 's2', userId: 'u-missing' },
        { staffId: 's3', userId: 'u1' },
      ],
    }));
    const details = res.findings.filter((f) => f.code === 'R4_STAFF_USER_LINK_MISMATCH').map((f) => f.detail).sort();
    expect(details).toEqual(['staff points at another user', 'staff→missing user', 'user points at another staff', 'user→missing staff']);
    expect(res.findings.filter((f) => f.code === 'R4_USER_BACKS_MULTIPLE_STAFF')).toHaveLength(1);
  });

  it('R5: portal flag without a linked user (GP-02)', () => {
    const res = reconcile(base({
      students: [{ studentId: 'st1', guardians: [
        { guardianId: 'g1', hasPortalAccess: true },
        { guardianId: 'g2', hasPortalAccess: true, userId: 'p2' },
        { guardianId: 'g3', hasPortalAccess: false },
      ] }],
    }));
    expect(res.findings.filter((f) => f.code === 'R5_PORTAL_FLAG_WITHOUT_LINK').map((f) => f.guardianId)).toEqual(['g1']);
  });

  describe('R5 split (CORE-5.B17)', () => {
    const users = [{ userId: 'parent-ok' }, { userId: 'parent-teacher' }, { userId: 'parent-gone-role' }, { userId: 'parent-elsewhere' }];
    const roles = [
      { userId: 'parent-ok', schoolId: 'A', role: 'Parent' },
      { userId: 'parent-teacher', schoolId: 'A', role: 'Teacher', roles: ['Teacher', 'Parent'] },
      { userId: 'parent-gone-role', schoolId: 'A', role: 'Parent', isActive: false },
      { userId: 'parent-elsewhere', schoolId: 'B', role: 'Parent' },
    ];
    const students = [
      { studentId: 'st1', primarySchoolId: 'A', guardians: [
        { guardianId: 'g-flag', hasPortalAccess: true },
        { guardianId: 'g-ok', userId: 'parent-ok' },
        { guardianId: 'g-teacher', userId: 'parent-teacher' },
        { guardianId: 'g-inactive', userId: 'parent-gone-role' },
        { guardianId: 'g-elsewhere', userId: 'parent-elsewhere' },
        { guardianId: 'g-ghost', userId: 'ghost-user' },
        { guardianId: 'g-foreign', userId: 'foreign-user' },
      ] },
    ];
    const r5 = (i: ReconcileInput) => reconcile(i).findings.filter((f) => f.code.startsWith('R5')).map((f) => [f.code, f.guardianId, f.detail ?? '']);

    it('with the pool read: each guardian lands in exactly one of the four, and a live Parent (or Teacher+Parent) is clean', () => {
      expect(r5(base({ users, roles, students, linkedUsersInPool: { 'ghost-user': null, 'foreign-user': 'tenant-2' } }))).toEqual([
        ['R5_PORTAL_FLAG_WITHOUT_LINK', 'g-flag', ''],
        ['R5_USER_NOT_PARENT_AT_SCHOOL', 'g-inactive', 'no live role'],
        ['R5_USER_NOT_PARENT_AT_SCHOOL', 'g-elsewhere', 'no live role'],
        ['R5_LINK_WITHOUT_USER', 'g-ghost', ''],
        ['R5_LINK_TO_OTHER_TENANT_USER', 'g-foreign', ''],
      ]);
    });

    it('a live role at the school without Parent is reported with the roles held', () => {
      const res = reconcile(base({ users: [{ userId: 'u' }], roles: [{ userId: 'u', schoolId: 'A', role: 'Teacher' }], students: [{ studentId: 's', primarySchoolId: 'A', guardians: [{ guardianId: 'g', userId: 'u' }] }] }));
      expect(res.findings).toEqual([expect.objectContaining({ code: 'R5_USER_NOT_PARENT_AT_SCHOOL', userId: 'u', schoolId: 'A', detail: 'Teacher' })]);
    });

    it('a pool user of this same tenant without a USER row is a link without user, not other-tenant', () => {
      const res = reconcile(base({ students: [{ studentId: 's', primarySchoolId: 'A', guardians: [{ guardianId: 'g', userId: 'x' }] }], linkedUsersInPool: { x: T } }));
      expect(res.findings.map((f) => f.code)).toEqual(['R5_LINK_WITHOUT_USER']);
    });

    it('without the pool, unknown links are counted as link without user and the split is reported as skipped', () => {
      const res = reconcile(base({ users, roles, students }));
      expect(res.findings.filter((f) => f.code === 'R5_LINK_TO_OTHER_TENANT_USER')).toHaveLength(0);
      expect(res.counts.R5_LINK_WITHOUT_USER).toBe(2);
      expect(res.skipped.join()).toContain('R5 other-tenant split');
      expect(summarize(res)).toEqual(expect.arrayContaining(['R5_LINK_WITHOUT_USER=2', 'R5_LINK_TO_OTHER_TENANT_USER=0', 'R5_USER_NOT_PARENT_AT_SCHOOL=2']));
    });

    it('linkedUserIdsOutsideTenant names each linked id with no USER row once', () => {
      expect(linkedUserIdsOutsideTenant([...students, { studentId: 'st2', guardians: [{ userId: 'ghost-user' }] }], users).sort()).toEqual(['foreign-user', 'ghost-user']);
    });
  });

  it('R12 is informational: counted, broken down, but does not make the run fail', () => {
    const res = reconcile(base({
      users: [
        { userId: 'a1', globalRole: 'TenantAdmin', status: 'active', lastLoginAt: 'x' },
        { userId: 'a2', globalRole: 'TenantAdmin', status: 'pending', staffId: 's9' },
        { userId: 'u1', globalRole: 'TenantUser' },
      ],
      staff: [{ staffId: 's9', userId: 'a2', employmentStatus: 'active' }],
    }));
    expect(res.counts.R12_TENANT_ADMIN).toBe(2);
    expect(hasFindings(res)).toBe(false);
    const lines = summarize(res);
    expect(lines).toContain('R12_TENANT_ADMIN=2 (informational)');
    expect(lines).toContain('  R12 no-staff;signed-in;active=1');
  });

  it('CORE-8.B12: R12 is broken down by creation path', () => {
    const res = reconcile(base({
      users: [
        { userId: 'a1', globalRole: 'TenantAdmin', createdBy: 'a1' },
        { userId: 'a2', globalRole: 'TenantAdmin', createdBy: 'a1' },
        { userId: 'a3', globalRole: 'TenantAdmin', createdBy: 'system:repair' },
        { userId: 'a4', globalRole: 'TenantAdmin' },
        { userId: 'u1', globalRole: 'TenantUser', createdBy: 'a1' },
      ],
    }));
    const lines = summarize(res);
    expect(lines).toEqual(expect.arrayContaining(['  R12 path admin-created=1', '  R12 path self-heal=1', '  R12 path system=1', '  R12 path unknown=1']));
    expect(creationPath({ userId: 'x', createdBy: 'SYSTEM' })).toBe('system');
  });
});

describe('core-iam-reconcile output safety', () => {
  const res = reconcile(base({
    users: [{ userId: 'user-secret-id', status: 'pending', lastLoginAt: 'x' }],
    students: [{ studentId: 'student-secret-id', guardians: [{ guardianId: 'guardian-secret-id', hasPortalAccess: true }] }],
  }));

  it('the summary carries counts only, no identifiers', () => {
    const text = summarize(res).join('\n');
    expect(text).toContain('R2_PENDING_AFTER_SIGN_IN=1');
    expect(text).not.toMatch(/secret-id|tenant-1/);
  });

  it('the CSV carries opaque ids', () => {
    expect(res.findings.map(findingToCsv).join('\n')).toContain('guardian-secret-id');
  });

  it('refuses a CSV path inside the repository', () => {
    const repo = path.resolve(__dirname, '..', '..');
    expect(() => assertCsvPathOutsideRepo(path.join(repo, 'out.csv'), repo)).toThrow(/outside the repository/);
    expect(() => assertCsvPathOutsideRepo('/tmp/edforge-deploys/r.csv', repo)).not.toThrow();
  });
});

describe('core-iam-reconcile args and Cognito mapping', () => {
  const req = ['--identity-table', 'i', '--academics-table', 'a', '--region', 'r', '--tenant', 't'];
  it('requires one tenant per run', () => {
    expect(() => parseArgs(req.slice(0, 6))).toThrow(/--tenant/);
    expect(parseArgs([...req, '--user-pool-id', 'p'])).toMatchObject({ tenant: 't', userPoolId: 'p' });
  });
  it('maps a Cognito user to its sub and Enabled', () => {
    expect(cognitoMember({ Username: 'x', Enabled: false, Attributes: [{ Name: 'sub', Value: 's1' }] })).toEqual({ sub: 's1', enabled: false });
    expect(cognitoMember({ Username: 'x' })).toEqual({ sub: 'x', enabled: true });
  });
  it('#1785: a user moved to a tenant pool is matched by its stable id, not its new sub', () => {
    expect(cognitoMember({ Username: 'x', Attributes: [{ Name: 'sub', Value: 'new' }, { Name: 'custom:edforgeUserId', Value: 'old' }] })).toEqual({ sub: 'old', enabled: true });
  });
});
