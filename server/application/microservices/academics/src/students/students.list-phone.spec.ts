/**
 * `GET /academics/students` with flag `acadStudentListPhone`: each row carries
 * the primary guardian's phone, in full for office and leadership roles and
 * masked (last three digits) for a Teacher, reusing the guardian directory's
 * rule. Off, the list is exactly what it was.
 */
import { StudentsService } from './students.service';
import { primaryGuardianPhone } from './guardian-directory';

const T = '11111111-1111-1111-1111-111111111111';
const PHONE = '980-123-4567';
const OTHER_PHONE = '9817654321';
const g = (over: Record<string, unknown> = {}) => ({
  guardianId: 'g1', firstName: 'Kamala', lastName: 'Shrestha', relationship: 'mother', phone: PHONE, isPrimary: true, canPickup: true, hasPortalAccess: false, ...over,
});
const student = (id: string, guardians: any[] | undefined, over: Record<string, unknown> = {}) => ({
  studentId: id, firstName: 'Asha', lastName: 'Rai', studentNumber: `SN-${id}`, currentGradeLevel: '3', status: 'active',
  entityType: 'STUDENT', tenantId: T, primarySchoolId: 'school', guardians, ...over,
}) as any;

const roster = () => [
  student('s1', [g({ guardianId: 'g0', isPrimary: false, phone: OTHER_PHONE }), g()]),
  student('s2', []),
  student('s3', undefined),
  student('s4', [g({ phone: undefined, alternatePhone: OTHER_PHONE })]),
];

function build(scope: any, contextRole = 'User', students = roster(), tenant: unknown[] = []) {
  const ddb: any = {
    getSystemClient: () => ({}),
    query: async () => ({ items: tenant }),
    getClient: jest.fn().mockResolvedValue({}),
    queryGSI: jest.fn().mockResolvedValue({ items: students, hasMore: false }),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => students.find((x) => key.endsWith(x.studentId))),
  };
  const dataScope: any = { resolveScope: jest.fn().mockResolvedValue(scope) };
  const svc = new (StudentsService as any)(ddb, {}, {}, {}, dataScope, {}, {}, {}, {}) as StudentsService;
  const ctx = { tenantId: T, userId: 'reader', jwtToken: 'j', role: contextRole } as any;
  return {
    list: (filters: any = {}, options: any = {}) => svc.listStudents('school', ctx, 50, undefined, filters, options),
  };
}
const byId = (res: any) => Object.fromEntries(res.items.map((i: any) => [i.studentId, i]));

const FULL_ROLES = ['TenantAdmin', 'Principal', 'VicePrincipal', 'Staff', 'Accountant', 'Counselor', 'Nurse'];

describe('primaryGuardianPhone', () => {
  it('takes the guardian marked primary, else the first; no guardian or no phone gives nothing', () => {
    expect(primaryGuardianPhone(student('a', [g({ isPrimary: false, phone: OTHER_PHONE }), g()]), true)).toEqual({ guardianName: 'Kamala Shrestha', guardianRelationship: 'mother', guardianPhone: PHONE });
    expect(primaryGuardianPhone(student('a', [g({ isPrimary: false, phone: OTHER_PHONE }), g({ guardianId: 'g2', isPrimary: false })]), true)).toEqual({ guardianName: 'Kamala Shrestha', guardianRelationship: 'mother', guardianPhone: OTHER_PHONE });
    expect(primaryGuardianPhone(student('a', [g()]), false)).toEqual({ guardianName: 'Kamala Shrestha', guardianRelationship: 'mother', guardianPhone: '*******567', guardianPhoneMasked: true });
    expect(primaryGuardianPhone(student('a', []), true)).toEqual({});
    expect(primaryGuardianPhone(student('a', undefined), false)).toEqual({});
    expect(primaryGuardianPhone(student('a', [g({ phone: '  ' })]), true)).toEqual({});
  });

  it('skips a contactRestricted guardian: a restricted primary gives way to the next usable guardian', () => {
    const restrictedPrimary = student('a', [g({ contactRestricted: true }), g({ guardianId: 'g2', isPrimary: false, phone: OTHER_PHONE })]);
    expect(primaryGuardianPhone(restrictedPrimary, true)).toEqual({ guardianName: 'Kamala Shrestha', guardianRelationship: 'mother', guardianPhone: OTHER_PHONE });
    expect(primaryGuardianPhone(restrictedPrimary, false)).toEqual({ guardianName: 'Kamala Shrestha', guardianRelationship: 'mother', guardianPhone: '*******321', guardianPhoneMasked: true });
  });

  it('every guardian contactRestricted: no phone fields at all', () => {
    const allRestricted = student('a', [g({ contactRestricted: true }), g({ guardianId: 'g2', isPrimary: false, phone: OTHER_PHONE, contactRestricted: true })]);
    expect(primaryGuardianPhone(allRestricted, true)).toEqual({});
    expect(primaryGuardianPhone(allRestricted, false)).toEqual({});
  });
});

describe('StudentsService.listStudents guardianPhone (acadStudentListPhone)', () => {
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });
  const on = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStudentListPhone: 'on' } }); };

  it('flag off: no row carries guardianPhone, and the response is what it was', async () => {
    const off = await build({ type: 'school', role: 'Principal' }).list();
    for (const item of off.items) {
      expect(item).not.toHaveProperty('guardianPhone');
      expect(item).not.toHaveProperty('guardianPhoneMasked');
    }
    expect(JSON.stringify(off)).not.toContain('4567');
    on();
    const onRes = await build({ type: 'school', role: 'Principal' }).list();
    const stripped = onRes.items.map(({ guardianName: _n, guardianRelationship: _r, guardianPhone: _p, guardianPhoneMasked: _m, ...rest }: any) => rest);
    expect(stripped).toEqual(off.items);
  });

  it.each(FULL_ROLES)('%s sees the primary guardian\'s phone in full', async (role) => {
    on();
    const items = byId(await build({ type: 'school', role }).list());
    expect(items.s1.guardianPhone).toBe(PHONE);
    expect(items.s1).not.toHaveProperty('guardianPhoneMasked');
  });

  it('a TenantAdmin context role sees in full whatever the scope role', async () => {
    on();
    expect(byId(await build({ type: 'school', role: undefined }, 'TenantAdmin').list()).s1.guardianPhone).toBe(PHONE);
  });

  it('a Teacher gets it masked, and no full number appears anywhere in the response', async () => {
    on();
    const res = await build({ type: 'section', role: 'Teacher', studentIds: ['s1', 's2', 's3', 's4'] }).list();
    const items = byId(res);
    expect(items.s1).toMatchObject({ guardianPhone: '*******567', guardianPhoneMasked: true });
    const body = JSON.stringify(res);
    expect(body).not.toContain(PHONE);
    expect(body).not.toContain('9801234567');
    expect(body).not.toContain(OTHER_PHONE);
  });

  it('masked on every list path: search, sort and total', async () => {
    on();
    const teacher = build({ type: 'section', role: 'Teacher', studentIds: ['s1', 's2', 's3', 's4'] });
    for (const res of [await teacher.list({ search: 'asha' }), await teacher.list({ sort: 'name' }), await teacher.list({}, { withTotal: true })]) {
      expect(byId(res).s1).toMatchObject({ guardianPhone: '*******567', guardianPhoneMasked: true });
      expect(JSON.stringify(res)).not.toContain(PHONE);
    }
    const staff = build({ type: 'school', role: 'Staff' });
    expect(byId(await staff.list({ sort: 'grade' })).s1.guardianPhone).toBe(PHONE);
  });

  it('no guardian, or a primary guardian with no phone: the field is absent', async () => {
    on();
    const items = byId(await build({ type: 'school', role: 'Principal' }).list());
    for (const id of ['s2', 's3', 's4']) {
      expect(items[id]).not.toHaveProperty('guardianPhone');
      expect(items[id]).not.toHaveProperty('guardianPhoneMasked');
      expect(items[id]).not.toHaveProperty('guardianName');
      expect(items[id]).not.toHaveProperty('guardianRelationship');
    }
  });

  it('a restricted guardian\'s phone never reaches a row, full or masked', async () => {
    on();
    const students = [
      student('r1', [g({ contactRestricted: true }), g({ guardianId: 'g2', isPrimary: false, phone: OTHER_PHONE })]),
      student('r2', [g({ contactRestricted: true }), g({ guardianId: 'g2', isPrimary: false, phone: OTHER_PHONE, contactRestricted: true })]),
    ];
    const full = byId(await build({ type: 'school', role: 'Principal' }, 'User', students).list());
    expect(full.r1.guardianPhone).toBe(OTHER_PHONE);
    expect(full.r2).not.toHaveProperty('guardianPhone');
    expect(full.r2).not.toHaveProperty('guardianPhoneMasked');
    const res = await build({ type: 'section', role: 'Teacher', studentIds: ['r1', 'r2'] }, 'User', students).list();
    const masked = byId(res);
    expect(masked.r1).toMatchObject({ guardianPhone: '*******321', guardianPhoneMasked: true });
    expect(masked.r2).not.toHaveProperty('guardianPhone');
    expect(JSON.stringify(res)).not.toContain('567');
  });

  it('names whose number it is, from the same guardian, to full and masked readers alike', async () => {
    on();
    const students = [student('w1', [
      g({ firstName: 'Hari', relationship: 'father', contactRestricted: true }),
      g({ guardianId: 'g2', isPrimary: false, firstName: 'Sita', lastName: 'Rai', relationship: 'guardian', phone: OTHER_PHONE }),
    ])];
    for (const [scope, phone] of [[{ type: 'school', role: 'Principal' }, OTHER_PHONE], [{ type: 'section', role: 'Teacher', studentIds: ['w1'] }, '*******321']] as const) {
      const res = await build(scope, 'User', students).list();
      expect(res.items[0]).toMatchObject({ guardianName: 'Sita Rai', guardianRelationship: 'guardian', guardianPhone: phone });
      expect(JSON.stringify(res)).not.toContain('contactRestricted');
    }
    const portal = await build({ type: 'student', role: 'Parent', studentIds: ['w1'] }, 'User', students).list();
    expect(JSON.stringify(portal)).not.toMatch(/Sita Rai|guardianName|guardianRelationship/);
  });

  it('a portal reader never receives it', async () => {
    on();
    const res = await build({ type: 'student', role: 'Parent', studentIds: ['s1'] }).list();
    expect(res.items[0]).not.toHaveProperty('guardianPhone');
    delete process.env.CORE_FLAGS_JSON;
    expect(JSON.stringify(res)).not.toContain('567');
  });

  it('a portal reader with no linked students gets an empty list, with no phone', async () => {
    on();
    for (const studentIds of [[], undefined]) {
      const res = await build({ type: 'student', role: 'Parent', studentIds }).list();
      expect(res).toEqual({ items: [], lastEvaluatedKey: undefined, hasMore: false });
    }
  });

  it('a per-tenant override turns it on for that tenant only', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { [`acadStudentListPhone@tenant:${T}`]: 'on' } });
    expect(byId(await build({ type: 'school', role: 'Principal' }).list()).s1.guardianPhone).toBe(PHONE);
  });
});

describe('a guardian marked no contact on a sibling', () => {
  it('has no phone on the list row', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadStudentListPhone: 'on' } });
    const rows = [student('a', [g()])];
    const res = await build({ type: 'school', role: 'Principal' }, 'User', rows, [{ guardians: [g({ contactRestricted: true })] }]).list();
    expect(res.items[0]).not.toHaveProperty('guardianPhone');
    delete process.env.CORE_FLAGS_JSON;
  });
});
