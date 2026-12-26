/**
 * CORE-11.B05 (GP-08) — `GET /academics/schools/:schoolId/guardians`: the
 * school's guardians gathered across its current students by normalised
 * email, else phone; searchable and filterable by link status; contact in
 * full for office and leadership roles, masked otherwise; staff only.
 */
import { ForbiddenException } from '@nestjs/common';
import { createAccessHarness, PERSONAS, roleTable, SCHOOL } from '../../../../test/access-harness';
import { DataScopeService, type DataScope } from '../common/services/data-scope.service';
import type { Student } from '../common/entities/student.entity';
import { gatherGuardians, guardianKey, GuardianDirectoryService, matchesSearch, maskPhone, toDirectoryItem } from './guardian-directory';
import { GuardianDirectoryController } from './guardian-directory.controller';

const T = 'tenant-1';
const ctx = { tenantId: T, userId: 'u', jwtToken: 'j', role: 'User' } as never;
let n = 0;
const student = (over: Partial<Student> & { guardians: Student['guardians'] }): Student => ({
  tenantId: T, studentId: `s-${++n}`, primarySchoolId: SCHOOL, firstName: 'Kid', lastName: 'Rai', currentGradeLevel: '5', status: 'active', ...over,
} as unknown as Student);
const g = (over: Record<string, unknown>) => ({ guardianId: `g-${++n}`, relationship: 'mother', firstName: 'Sita', lastName: 'Rai', isPrimary: false, hasPortalAccess: false, canPickup: true, ...over });

describe('guardian gathering (CORE-11.B05)', () => {
  it('one guardian across two students by email, ignoring case and spaces; the best link status wins', () => {
    const [entry] = gatherGuardians(T, [
      student({ firstName: 'Asha', guardians: [g({ email: 'Sita@Example.test ', portalIntent: true })] as never }),
      student({ firstName: 'Hari', guardians: [g({ email: 'sita@example.test', userId: 'u1' })] as never }),
    ]);
    expect(entry.students.map((s) => s.firstName)).toEqual(['Asha', 'Hari']);
    expect(entry.students.map((s) => s.linkStatus)).toEqual(['missing', 'linked']);
    expect(entry.linkStatus).toBe('linked');
  });

  it('by phone digits when there is no email; separate guardians when neither matches', () => {
    const out = gatherGuardians(T, [
      student({ guardians: [g({ phone: '+977 980-0000001' })] as never }),
      student({ guardians: [g({ phone: '9779800000001' })] as never }),
      student({ guardians: [g({ firstName: 'Ram' })] as never }),
      student({ guardians: [g({ firstName: 'Ram' })] as never }),
    ]);
    expect(out.map((e) => e.students.length).sort()).toEqual([1, 1, 2]);
  });

  it('the key is stable and carries no contact detail', () => {
    const key = guardianKey(T, { email: 'sita@example.test', guardianId: 'x' }, 's');
    expect(guardianKey(T, { email: 'SITA@example.test', guardianId: 'y' }, 'other')).toBe(key);
    expect(key).not.toContain('sita');
  });

  it('masked contact for a reader without contact rights; full for one with', () => {
    const [entry] = gatherGuardians(T, [student({ guardians: [g({ email: 'sita@example.test', phone: '9800000001' })] as never })]);
    expect(toDirectoryItem(entry, true)).toMatchObject({ email: 'sita@example.test', phone: '9800000001', contactMasked: false });
    expect(toDirectoryItem(entry, false)).toMatchObject({ email: '***@example.test', phone: '*******001', contactMasked: true });
    expect(maskPhone(undefined)).toBeUndefined();
  });

  it('search matches the guardian\'s name, email or phone, or a child\'s name', () => {
    const [entry] = gatherGuardians(T, [student({ firstName: 'Asha', guardians: [g({ email: 'sita@example.test', phone: '9800000001' })] as never })]);
    for (const q of ['sita', 'RAI', 'example.test', '98000', 'asha', 'sita asha']) expect([q, matchesSearch(entry, q)]).toEqual([q, true]);
    expect(matchesSearch(entry, 'hari')).toBe(false);
  });
});

function service(roster: Student[], scope: DataScope) {
  const ddb = { getClient: jest.fn().mockResolvedValue({}), queryGSI: jest.fn().mockResolvedValue({ items: roster }), getSystemClient: () => ({}), query: async () => ({ items: [] }) };
  const dataScope = { resolveScope: jest.fn().mockResolvedValue(scope) };
  return new GuardianDirectoryService(ddb as never, dataScope as never);
}

describe('GuardianDirectoryService (CORE-11.B05)', () => {
  const asha = student({ firstName: 'Asha', guardians: [g({ firstName: 'Sita', email: 'sita@example.test', userId: 'u1' })] as never });
  const hari = student({ firstName: 'Hari', guardians: [g({ firstName: 'Ram', lastName: 'Thapa', email: 'ram@example.test', portalIntent: true })] as never });
  const left = student({ firstName: 'Gone', status: 'withdrawn' as never, guardians: [g({ firstName: 'Old', email: 'old@example.test' })] as never });

  it('a Principal sees every current student\'s guardians in full; withdrawn students\' guardians are left out', async () => {
    const page = await service([asha, hari, left], { type: 'school', schoolId: SCHOOL, role: 'Principal' }).list(SCHOOL, {}, ctx);
    expect(page.items.map((i) => i.firstName)).toEqual(['Sita', 'Ram']);
    expect(page.items[0]).toMatchObject({ email: 'sita@example.test', contactMasked: false });
    expect(page).toMatchObject({ total: 2, hasMore: false });
  });

  it('a Teacher sees only the guardians of the students in their sections, masked', async () => {
    const page = await service([asha, hari], { type: 'section', schoolId: SCHOOL, sectionIds: ['sec'], studentIds: [hari.studentId], role: 'Teacher' }).list(SCHOOL, {}, ctx);
    expect(page.items.map((i) => i.firstName)).toEqual(['Ram']);
    expect(page.items[0]).toMatchObject({ email: '***@example.test', contactMasked: true });
  });

  it('a guardian or a student (student-level scope) is refused', async () => {
    await expect(service([asha], { type: 'student', schoolId: SCHOOL, studentIds: [asha.studentId], role: 'Parent' }).list(SCHOOL, {}, ctx))
      .rejects.toBeInstanceOf(ForbiddenException);
  });

  it('filters by link status and search, and pages with a cursor and a total', async () => {
    const svc = service([asha, hari], { type: 'school', schoolId: SCHOOL, role: 'Staff' });
    expect((await svc.list(SCHOOL, { linkStatus: 'missing' }, ctx)).items.map((i) => i.firstName)).toEqual(['Ram']);
    expect((await svc.list(SCHOOL, { search: 'asha' }, ctx)).items.map((i) => i.firstName)).toEqual(['Sita']);
    const first = await svc.list(SCHOOL, { limit: 1 }, ctx);
    expect(first).toMatchObject({ total: 2, hasMore: true });
    const second = await svc.list(SCHOOL, { limit: 1, cursor: first.lastEvaluatedKey }, ctx);
    expect([...first.items, ...second.items].map((i) => i.firstName)).toEqual(['Sita', 'Ram']);
    expect(second.hasMore).toBe(false);
  });
});

describe('guardian directory role table (CORE-11.B05)', () => {
  it('staff with a school or section scope may list; guardians, students and no role may not', async () => {
    const h = createAccessHarness({ service: 'academics' });
    const ddb = { getSystemClient: () => ({}), getClient: async () => ({}), queryGSI: async () => ({ items: [] }), query: async () => ({ items: [] }), getItem: async () => null };
    const route = { controller: GuardianDirectoryController, handler: GuardianDirectoryController.prototype.listGuardians, params: { schoolId: SCHOOL } };
    const out = await roleTable(h, route, async (user) => {
      const svc = new GuardianDirectoryService(ddb as never, new DataScopeService(h.identityClient as never, ddb as never));
      await svc.list(SCHOOL, {}, { tenantId: user.tenantId, userId: user.userId, email: user.email, role: user.globalRole, jwtToken: 'user-jwt' } as never);
    });
    expect(out).toMatchObject({ TenantAdmin: 'allow', Principal: 'allow', Staff: 'allow', Teacher: 'allow', Parent: 403, Student: 403, NoRole: 403 });
    expect(Object.keys(out).sort()).toEqual([...PERSONAS].sort());
  });
});

describe('guardian directory by tag and saved group (#1948)', () => {
  const a = student({ firstName: 'A', guardians: [g({ firstName: 'GA', email: 'ga@example.test' })] as never });
  const b = student({ firstName: 'B', guardians: [g({ firstName: 'GB', email: 'gb@example.test' })] as never });
  const c = student({ firstName: 'C', guardians: [g({ firstName: 'GC', email: 'gc@example.test' })] as never });
  const principal = { type: 'school', schoolId: SCHOOL, role: 'Principal' } as DataScope;

  function withPeople(tagHolders: string[], groupMembers: string[]) {
    const ddb = { getClient: jest.fn().mockResolvedValue({}), queryGSI: jest.fn().mockResolvedValue({ items: [a, b, c] }), getSystemClient: () => ({}), query: async () => ({ items: [] }) };
    const dataScope = { resolveScope: jest.fn().mockResolvedValue(principal) };
    const tags = { tagStudentIds: jest.fn().mockResolvedValue(new Set(tagHolders)) };
    const groups = { resolveGroupStudentIds: jest.fn().mockResolvedValue(groupMembers) };
    return { svc: new GuardianDirectoryService(ddb as never, dataScope as never, tags as never, groups as never), tags, groups };
  }

  it('keeps the guardians of students holding any of the tags', async () => {
    const { svc, tags } = withPeople([a.studentId, c.studentId], []);
    const page = await svc.list(SCHOOL, { tagId: 't1, t2,t1' }, ctx);
    expect(tags.tagStudentIds).toHaveBeenCalledWith(SCHOOL, ['t1', 't2'], ctx);
    expect(page.items.map((i) => i.firstName)).toEqual(['GA', 'GC']);
  });

  it('a group and a tag together keep only students in both', async () => {
    const { svc } = withPeople([a.studentId, c.studentId], [b.studentId, c.studentId]);
    const page = await svc.list(SCHOOL, { tagId: 't1', groupId: '66666666-6666-4666-8666-666666666666' }, ctx);
    expect(page.items.map((i) => i.firstName)).toEqual(['GC']);
    expect(page.total).toBe(1);
  });

  it('with no filter the tag and group services are not read', async () => {
    const { svc, tags, groups } = withPeople([], []);
    expect((await svc.list(SCHOOL, {}, ctx)).total).toBe(3);
    expect(tags.tagStudentIds).not.toHaveBeenCalled();
    expect(groups.resolveGroupStudentIds).not.toHaveBeenCalled();
  });
});
