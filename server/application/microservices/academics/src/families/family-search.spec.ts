/**
 * ACAD-6.B03 (#1261.3) — what a family search matches and how households
 * are assembled. The full reads are proven over DynamoDB Local
 * (family-search.integration.spec.ts); the role table is in
 * families-staff-only.role-table.spec.ts.
 */
import { familySearchQuerySchema } from '@aibrains/shared-types';
import { FamilySearchService, studentMatches } from './family-search';

const SCHOOL = 'bbbbbbbb-0000-4000-8000-000000000001';
const g = (over: Record<string, unknown> = {}) => ({ guardianId: 'g', relationship: 'mother', firstName: 'Sita', lastName: 'Gurung', phone: '980-123-4567', isPrimary: true, hasPortalAccess: false, canPickup: true, ...over });
const s = (studentId: string, over: Record<string, unknown> = {}) => ({ studentId, firstName: 'Asha', lastName: 'Rai', studentNumber: 'SEBS-0042', currentGradeLevel: '3', status: 'active', guardians: [g()], ...over }) as any;

describe('familySearchQuerySchema', () => {
  it('needs at least two characters', () => {
    expect(familySearchQuerySchema.safeParse({ q: 'R' }).success).toBe(false);
    expect(familySearchQuerySchema.safeParse({ q: ' Ra ', limit: '10' }).data).toEqual({ q: 'Ra', limit: 10 });
  });
});

describe('studentMatches', () => {
  it('a phone in any format matches the stored digits, the alternate phone too, and is not read as a name', () => {
    expect(studentMatches(s('a'), '+977 9801234567')).toEqual(['guardian_phone']);
    expect(studentMatches(s('a', { guardians: [g({ phone: undefined, alternatePhone: '9807654321' })] }), '980 765 4321')).toEqual(['guardian_phone']);
    expect(studentMatches(s('a'), '9800000000')).toEqual([]);
  });

  it('names match word by word without case or accents; a guardian name; a student number prefix', () => {
    expect(studentMatches(s('a', { firstName: 'Ásha' }), 'asha rai')).toEqual(['child_name']);
    expect(studentMatches(s('a'), 'sita')).toEqual(['guardian_name']);
    expect(studentMatches(s('a'), 'sebs-004')).toEqual(['student_number']);
    expect(studentMatches(s('a', { studentNumber: '2081001' }), '2081001')).toEqual(['student_number']);
    expect(studentMatches(s('a'), 'Thapa')).toEqual([]);
  });
});

describe('FamilySearchService.search', () => {
  function build(roster: any[], families: any[], members: any[], scope: any = { type: 'school', role: 'Principal' }) {
    const ddb: any = {
      getSystemClient: () => ({}),
      getClient: jest.fn().mockResolvedValue({}),
      queryGSI: jest.fn().mockResolvedValue({ items: families, hasMore: false }),
      query: jest.fn().mockResolvedValue({ items: members, hasMore: false }),
    };
    const directory: any = { roster: jest.fn().mockResolvedValue(roster) };
    return new FamilySearchService(ddb, { resolveScope: jest.fn().mockResolvedValue(scope) } as any, directory);
  }
  const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'User' } as any;
  const fam = { familyId: 'f1', schoolId: SCHOOL, name: 'Rai family', primaryContact: { name: 'Sita Gurung' }, isActive: true, createdAt: 'x', updatedAt: 'x' };
  const members = [{ familyId: 'f1', studentId: 'a' }, { familyId: 'f1', studentId: 'b' }, { familyId: 'other-school', studentId: 'c' }];
  const roster = [s('a'), s('b', { firstName: 'Bina', status: 'withdrawn', guardians: [g({ guardianId: 'g2' })] }), s('c', { firstName: 'Chandra', lastName: 'Thapa', guardians: [] }), s('m', { firstName: 'Asha', mergedIntoStudentId: 'a' })];

  it('a matched child brings the whole family with grade and status, guardians gathered once; a child in no family is a household of one', async () => {
    const page = await build(roster, [fam], members).search(SCHOOL, { q: 'Asha' }, ctx);
    expect(page.total).toBe(1);
    expect(page.items[0]).toMatchObject({ family: { id: 'f1' }, matchedOn: ['child_name'] });
    expect(page.items[0].children.map((c) => [c.studentId, c.gradeLevel, c.status])).toEqual([['a', '3', 'active'], ['b', '3', 'withdrawn']]);
    expect(page.items[0].guardians).toHaveLength(1);
    expect(page.items[0].guardians[0].phone).toBe('980-123-4567');
    const alone = await build(roster, [fam], members).search(SCHOOL, { q: 'Chandra' }, ctx);
    expect(alone.items).toEqual([expect.objectContaining({ family: null, children: [expect.objectContaining({ studentId: 'c' })], guardians: [] })]);
  });

  it('a phone search finds the family; a family name matches; masked contact for roles without it', async () => {
    const page = await build(roster, [fam], members, { type: 'school', role: 'Teacher' }).search(SCHOOL, { q: '9801234567' }, ctx);
    expect(page.items[0].matchedOn).toEqual(['guardian_phone']);
    expect(page.items[0].guardians[0]).toMatchObject({ contactMasked: true, phone: '*******567' });
    expect((await build(roster, [fam], members).search(SCHOOL, { q: 'rai family' }, ctx)).items[0].matchedOn).toEqual(['family_name']);
  });

  it('pages by offset with the total; a cursor is bound to its search; a student scope is refused', async () => {
    const many = Array.from({ length: 3 }, (_, i) => s(`k${i}`, { lastName: `Rai${i}` }));
    const svc = build(many, [], []);
    const first = await svc.search(SCHOOL, { q: 'Asha', limit: 2 }, ctx);
    expect(first).toMatchObject({ total: 3, hasMore: true });
    const second = await svc.search(SCHOOL, { q: 'Asha', limit: 2, cursor: first.lastEvaluatedKey }, ctx);
    expect(second.items.map((i) => i.children[0].studentId)).toEqual(['k2']);
    await expect(svc.search(SCHOOL, { q: 'Bina', cursor: first.lastEvaluatedKey }, ctx)).rejects.toThrow();
    await expect(build([], [], [], { type: 'student' }).search(SCHOOL, { q: 'Asha' }, ctx)).rejects.toMatchObject({ response: { code: 'FAMILY_SEARCH_STAFF_ONLY' } });
  });
});

describe('FamilySearchService.withMembers — the families list with include=members (W1C-2.7, #1556)', () => {
  const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'User' } as any;
  const dto = (familyId: string) => ({ id: familyId, schoolId: SCHOOL, name: `${familyId} family`, primaryContact: { name: 'x' }, createdBy: 'x', createdAt: 'x', updatedAt: 'x' }) as any;
  function build(roster: any[], members: any[], scope: any = { type: 'school', role: 'Principal' }) {
    const ddb: any = { getSystemClient: () => ({}), getClient: jest.fn().mockResolvedValue({}), query: jest.fn().mockResolvedValue({ items: members, hasMore: false }) };
    const directory: any = { roster: jest.fn().mockResolvedValue(roster) };
    return { svc: new FamilySearchService(ddb, { resolveScope: jest.fn().mockResolvedValue(scope) } as any, directory), ddb, directory };
  }
  const roster = [
    s('a'), s('b', { firstName: 'Bina', guardians: [g({ guardianId: 'g2', relationship: 'father', firstName: 'Ram', phone: '980-765-4321' })] }),
    s('c', { firstName: 'Chandra', guardians: [] }), s('m', { mergedIntoStudentId: 'a' }),
  ];
  const members = [{ familyId: 'f1', studentId: 'b' }, { familyId: 'f1', studentId: 'a' }, { familyId: 'f1', studentId: 'm' }, { familyId: 'f2', studentId: 'c' }, { familyId: 'elsewhere', studentId: 'a' }];

  it('marks a guardian whose mark is on a child outside the family', async () => {
    const { svc, ddb } = build(roster, members);
    ddb.query.mockImplementation(async (_c: unknown, _t: string, prefix: string) => ({ items: prefix === 'STUDENT#' ? [{ guardians: [g({ contactRestricted: true })] }] : members, hasMore: false }));
    const [item] = await svc.withMembers(SCHOOL, [dto('f1')], ctx);
    expect(item.guardians!.find((x) => x.students[0].studentId === 'a')!.contactRestricted).toBe(true);
  });

  it('gives each family its children (sorted, with grade and status) and its guardians, the search household shape', async () => {
    const { svc } = build(roster, members);
    const items = await svc.withMembers(SCHOOL, [dto('f1'), dto('f2'), dto('f3')], ctx);
    expect(items.map((i) => [i.id, i.children!.map((c) => c.studentId)])).toEqual([['f1', ['a', 'b']], ['f2', ['c']], ['f3', []]]);
    expect(items[0].children![0]).toEqual({ studentId: 'a', firstName: 'Asha', lastName: 'Rai', studentNumber: 'SEBS-0042', gradeLevel: '3', status: 'active' });
    expect(items[0].guardians!.map((x) => x.firstName).sort()).toEqual(['Ram', 'Sita']);
    expect(items[1].guardians).toEqual([]);
    expect(items[0]).toMatchObject({ id: 'f1', name: 'f1 family' });
  });

  it('masks guardian contact for roles without full contact and keeps to a class scope', async () => {
    const { svc } = build(roster, members, { type: 'class', role: 'Teacher', studentIds: ['b'] });
    const [f1] = await svc.withMembers(SCHOOL, [dto('f1')], ctx);
    expect(f1.children!.map((c) => c.studentId)).toEqual(['b']);
    expect(f1.guardians![0]).toMatchObject({ contactMasked: true });
  });

  it('an empty page reads nothing', async () => {
    const { svc, ddb, directory } = build(roster, members);
    expect(await svc.withMembers(SCHOOL, [], ctx)).toEqual([]);
    expect(ddb.query).not.toHaveBeenCalled();
    expect(directory.roster).not.toHaveBeenCalled();
  });
});

describe('FamilySearchService.withMemberIds — the families list with includeMembers=true (NET-2, #752)', () => {
  const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'User' } as any;
  const dto = (familyId: string) => ({ id: familyId, schoolId: SCHOOL, name: `${familyId} family`, primaryContact: { name: 'x' }, createdBy: 'x', createdAt: 'x', updatedAt: 'x' }) as any;
  const members = [{ familyId: 'f1', studentId: 'b' }, { familyId: 'f1', studentId: 'a' }, { familyId: 'f2', studentId: 'c' }, { familyId: 'elsewhere', studentId: 'a' }];
  function build(scope: any = { type: 'school', role: 'Principal' }) {
    const ddb: any = { getSystemClient: () => ({}), getClient: jest.fn().mockResolvedValue({}), query: jest.fn().mockResolvedValue({ items: members, hasMore: false }) };
    const directory: any = { roster: jest.fn() };
    return { svc: new FamilySearchService(ddb, { resolveScope: jest.fn().mockResolvedValue(scope) } as any, directory), ddb, directory };
  }

  it('gives each family its sorted member student ids from the member rows, with no roster read', async () => {
    const { svc, directory } = build();
    const items = await svc.withMemberIds(SCHOOL, [dto('f1'), dto('f2'), dto('f3')], ctx);
    expect(items.map((i) => [i.id, i.memberStudentIds])).toEqual([['f1', ['a', 'b']], ['f2', ['c']], ['f3', []]]);
    expect(directory.roster).not.toHaveBeenCalled();
  });

  it('keeps to a class scope', async () => {
    const { svc } = build({ type: 'class', role: 'Teacher', studentIds: ['b'] });
    const [f1] = await svc.withMemberIds(SCHOOL, [dto('f1')], ctx);
    expect(f1.memberStudentIds).toEqual(['b']);
  });

  it('an empty page reads nothing', async () => {
    const { svc, ddb } = build();
    expect(await svc.withMemberIds(SCHOOL, [], ctx)).toEqual([]);
    expect(ddb.query).not.toHaveBeenCalled();
  });
});
