import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { AcademicsSearchService, contactRow, sectionRow, studentRow } from './search.service';
import { AcademicsSearchController } from './search.controller';
import { GuardianDirectoryService } from '../students/guardian-directory';
import type { RequestContext } from '../common/entities/base.entity';

const SCHOOL = '11111111-1111-4111-8111-111111111111';
const ctx = (role: string): RequestContext => ({ userId: 'u-1', tenantId: 't-1', email: 'x@example.test', role, jwtToken: 'jwt' });

const student = {
  studentId: 's-1', firstName: 'Maya', lastName: 'Okafor', studentNumber: 'S-1042', currentGradeLevel: '5', status: 'active',
  guardians: [{ guardianId: 'g-1', firstName: 'Ruth', lastName: 'Okafor', phone: '9801234567', email: 'ruth@example.test' }],
};
const guardian = {
  key: 'k-1', firstName: 'Ruth', lastName: 'Okafor', linkStatus: 'linked', contactMasked: false,
  email: 'ruth@example.test', phone: '9801234567',
  students: [{ studentId: 's-1', guardianId: 'g-1', firstName: 'Maya', lastName: 'Okafor', linkStatus: 'linked' }],
};
const section = {
  sectionId: 'sec-1', schoolId: SCHOOL, sectionNumber: '5A', courseName: 'Mathematics', gradeLevel: '5', primaryTeacherName: 'Ann Lee',
};

function build(opts: { scope?: string; scopeRole?: string; allowed?: Record<string, boolean> } = {}) {
  const dataScope = { resolveScope: jest.fn().mockResolvedValue({ type: opts.scope ?? 'school', schoolId: SCHOOL, role: opts.scopeRole }) };
  const identityClient = {
    checkPermission: jest.fn(async (_u: string, resource: string) => ({ allowed: opts.allowed?.[resource] ?? true })),
  };
  const students = { listStudents: jest.fn().mockResolvedValue({ items: [student], hasMore: true }) };
  const sections = { listSections: jest.fn().mockResolvedValue({ items: [section], hasMore: false }) };
  const directory = { list: jest.fn().mockResolvedValue({ items: [guardian], hasMore: false, total: 1 }) };
  const service = new AcademicsSearchService(dataScope as never, identityClient as never, students as never, sections as never, directory as never);
  return { service, dataScope, identityClient, students, sections, directory };
}

describe('AcademicsSearchService (#2401)', () => {
  it('answers students, contacts and sections for a school-wide reader, each from its list read', async () => {
    const { service, students, sections, directory, identityClient } = build();
    const res = await service.search(SCHOOL, { q: 'okafor', limit: 5 }, ctx('TenantAdmin'));

    expect(identityClient.checkPermission).not.toHaveBeenCalled();
    expect(students.listStudents).toHaveBeenCalledWith(SCHOOL, expect.objectContaining({ schoolId: SCHOOL }), 5, undefined, { search: 'okafor' }, {});
    expect(directory.list).toHaveBeenCalledWith(SCHOOL, { search: 'okafor', limit: 5 }, expect.anything());
    expect(sections.listSections).toHaveBeenCalledWith(SCHOOL, expect.anything(), 5, undefined, { search: 'okafor', status: 'open' });
    expect(res).toEqual({
      schoolId: SCHOOL,
      q: 'okafor',
      groups: {
        students: { items: [{ id: 's-1', kind: 'student', schoolId: SCHOOL, title: 'Maya Okafor', subtitle: '5', open: { studentId: 's-1' }, student: { gradeLevel: '5', studentNumber: 'S-1042' } }], hasMore: true },
        contacts: { items: [{ id: 'k-1', kind: 'contact', schoolId: SCHOOL, title: 'Ruth Okafor', subtitle: 'Guardian of Maya Okafor', open: { studentId: 's-1', guardianId: 'g-1' } }], hasMore: false },
        sections: { items: [{ id: 'sec-1', kind: 'section', schoolId: SCHOOL, title: 'Mathematics 5A', subtitle: '5 · Ann Lee', open: { sectionId: 'sec-1' } }], hasMore: false },
      },
    });
  });

  it('never carries a phone number or an email in a row', async () => {
    const { service } = build();
    const res = await service.search(SCHOOL, { q: '9801234567', limit: 5 }, ctx('TenantAdmin'));
    const text = JSON.stringify(res.groups);
    expect(text).not.toContain('9801234567');
    expect(text).not.toContain('@example.test');
  });

  it('refuses a Student or Parent (student scope)', async () => {
    const { service, students } = build({ scope: 'student' });
    await expect(service.search(SCHOOL, { q: 'maya', limit: 5 }, ctx('Parent'))).rejects.toThrow(ForbiddenException);
    expect(students.listStudents).not.toHaveBeenCalled();
  });

  it('leaves out the groups whose permission the caller lacks', async () => {
    const { service, students, directory } = build({ scope: 'section', allowed: { students: false, scheduling: true } });
    const res = await service.search(SCHOOL, { q: 'math', limit: 5 }, ctx('Teacher'));
    expect(Object.keys(res.groups)).toEqual(['sections']);
    expect(students.listStudents).not.toHaveBeenCalled();
    expect(directory.list).not.toHaveBeenCalled();
  });

  it('refuses a caller who can open none of its groups', async () => {
    const { service } = build({ allowed: { students: false, scheduling: false } });
    await expect(service.search(SCHOOL, { q: 'math', limit: 5 }, ctx('Staff'))).rejects.toMatchObject({ response: { code: 'SEARCH_NOT_PERMITTED' } });
  });

  it('marks a failed group unavailable and still answers the others', async () => {
    const { service, sections } = build();
    sections.listSections.mockRejectedValueOnce(new Error('boom'));
    const res = await service.search(SCHOOL, { q: 'maya', limit: 5 }, ctx('TenantAdmin'));
    expect(res.groups.sections).toEqual({ items: [], hasMore: false, unavailable: true });
    expect(res.groups.students?.items).toHaveLength(1);
  });

  it('caps each group at limit', async () => {
    const { service, students } = build();
    students.listStudents.mockResolvedValueOnce({ items: [student, { ...student, studentId: 's-2' }, { ...student, studentId: 's-3' }], hasMore: false });
    const res = await service.search(SCHOOL, { q: 'okafor', limit: 2 }, ctx('TenantAdmin'));
    expect(res.groups.students?.items.map((r) => r.id)).toEqual(['s-1', 's-2']);
  });
});

describe('search rows', () => {
  it('a student row names a status other than active', () => {
    expect(studentRow({ ...student, middleName: 'J', status: 'withdrawn' } as never, SCHOOL)).toMatchObject({ title: 'Maya J Okafor', subtitle: '5 · withdrawn' });
  });

  it('a contact row names up to three children', () => {
    const kids = ['A', 'B', 'C', 'D', 'E'].map((n, i) => ({ studentId: `s-${i}`, guardianId: `g-${i}`, firstName: n, lastName: 'Okafor', linkStatus: 'linked' }));
    expect(contactRow({ ...guardian, students: kids } as never, SCHOOL)).toMatchObject({
      subtitle: 'Guardian of A Okafor, B Okafor, C Okafor and 2 more',
      open: { studentId: 's-0', guardianId: 'g-0' },
    });
  });

  it('a section row prefers the section name', () => {
    expect(sectionRow({ ...section, sectionName: 'Grade 5 A', primaryTeacherName: undefined } as never)).toMatchObject({ title: 'Grade 5 A', subtitle: '5' });
  });
});

describe('AcademicsSearchController (#2401)', () => {
  const tenant = { userId: 'u-1', tenantId: 't-1', email: 'x@example.test', globalRole: 'TenantAdmin' };
  const req = { headers: { authorization: 'Bearer jwt' } };

  it.each([[{}], [{ q: 'a' }], [{ q: 'x'.repeat(101) }], [{ q: 'maya', limit: '21' }], [{ q: 'maya', limit: '0' }]])('refuses %j with 400 SEARCH_QUERY_INVALID', async (query) => {
    const controller = new AcademicsSearchController({ search: jest.fn() } as never);
    const err = await controller.search(SCHOOL, query, tenant as never, req as never).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: 'SEARCH_QUERY_INVALID' });
  });

  it('trims q and defaults limit to 5', async () => {
    const search = jest.fn().mockResolvedValue({});
    const controller = new AcademicsSearchController({ search } as never);
    await controller.search(SCHOOL, { q: '  maya ' }, tenant as never, req as never);
    expect(search).toHaveBeenCalledWith(SCHOOL, { q: 'maya', limit: 5 }, expect.objectContaining({ role: 'TenantAdmin', jwtToken: 'jwt' }));
  });
});

describe('a typed phone number finds the contact, without the number (#2401, #2402 follow-up)', () => {
  const roster = [{ ...student, entityType: 'STUDENT', guardians: [{ ...student.guardians[0], relationship: 'Mother' }] }];

  function withRealDirectory(scope: { type: string; role: string; studentIds?: string[] }) {
    const dataScope = { resolveScope: jest.fn().mockResolvedValue({ schoolId: SCHOOL, ...scope }) };
    const db = { getSystemClient: () => ({}), query: async () => ({ items: [] }), getClient: jest.fn().mockResolvedValue({}), queryGSI: jest.fn().mockResolvedValue({ items: roster }) };
    const directory = new GuardianDirectoryService(db as never, dataScope as never);
    const identityClient = { checkPermission: jest.fn().mockResolvedValue({ allowed: true }) };
    const empty = { listStudents: jest.fn().mockResolvedValue({ items: [], hasMore: false }), listSections: jest.fn().mockResolvedValue({ items: [], hasMore: false }) };
    return new AcademicsSearchService(dataScope as never, identityClient as never, empty as never, empty as never, directory);
  }

  it('matches on normalised digits for a role that sees contacts in full', async () => {
    const res = await withRealDirectory({ type: 'school', role: 'Principal' }).search(SCHOOL, { q: '+977 980-123-4567', limit: 5 }, ctx('Principal'));
    expect(res.groups.contacts?.items).toEqual([expect.objectContaining({ kind: 'contact', title: 'Ruth Okafor', open: { studentId: 's-1', guardianId: 'g-1' } })]);
    expect(JSON.stringify(res)).not.toContain('1234567');
  });

  it('does not match on a phone for a role that sees contacts masked (the directory rule today)', async () => {
    const res = await withRealDirectory({ type: 'section', role: 'Teacher', studentIds: ['s-1'] }).search(SCHOOL, { q: '9801234567', limit: 5 }, ctx('Teacher'));
    expect(res.groups.contacts?.items).toEqual([]);
  });
});

describe('student rows name the class', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  afterEach(() => { if (saved === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved; });

  it('asks for the class section when class sections are on, and writes the class', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { 'acadStudentClassSection@tenant:t-1': 'on' } });
    const { service, students } = build();
    students.listStudents.mockResolvedValueOnce({ items: [{ ...student, currentGradeLevel: 'Grade 8', classSection: 'B' }], hasMore: false });
    const res = await service.search(SCHOOL, { q: 'maya', limit: 5 }, ctx('TenantAdmin'));
    expect(students.listStudents).toHaveBeenCalledWith(SCHOOL, expect.anything(), 5, undefined, { search: 'maya' }, { include: ['classSection'] });
    expect(res.groups.students?.items[0]).toMatchObject({
      subtitle: 'Grade 8 B', student: { gradeLevel: 'Grade 8', classSection: 'B', studentNumber: 'S-1042' },
    });
  });

  it('falls back to the grade when there is no class section, and never asks while they are off', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({});
    const { service, students } = build();
    const res = await service.search(SCHOOL, { q: 'maya', limit: 5 }, ctx('TenantAdmin'));
    expect(students.listStudents).toHaveBeenCalledWith(SCHOOL, expect.anything(), 5, undefined, { search: 'maya' }, {});
    expect(res.groups.students?.items[0].subtitle).toBe('5');
    expect(res.groups.students?.items[0].student).not.toHaveProperty('classSection');
  });
});

describe('AcademicsSearchController switch (#2401)', () => {
  const saved = process.env.CORE_FLAGS_JSON;
  afterEach(() => { if (saved === undefined) delete process.env.CORE_FLAGS_JSON; else process.env.CORE_FLAGS_JSON = saved; });
  const http = { switchToHttp: () => ({ getRequest: () => ({ user: { tenantId: 't-1' } }) }) } as never;
  const switchGuard = () => {
    const guards = Reflect.getMetadata('__guards__', AcademicsSearchController.prototype.search) ?? [];
    return guards[0] as new () => { canActivate(c: never): Promise<boolean> };
  };

  it('runs the acadSchoolSearch switch before the permission checks', () => {
    const guards = Reflect.getMetadata('__guards__', AcademicsSearchController.prototype.search) ?? [];
    expect(guards).toHaveLength(1);
  });

  it('answers 404 FEATURE_DISABLED while acadSchoolSearch is off (the default)', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({});
    const Guard = switchGuard();
    const err = await new Guard().canActivate(http).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundException);
    expect((err as NotFoundException).getResponse()).toMatchObject({ code: 'FEATURE_DISABLED', meta: { flag: 'acadSchoolSearch' } });
  });

  it('lets the search through once acadSchoolSearch is on for the tenant in the academics parameter', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { 'acadSchoolSearch@tenant:t-1': 'on' } });
    await expect(new (switchGuard())().canActivate(http)).resolves.toBe(true);
    process.env.CORE_FLAGS_JSON = JSON.stringify({ finance: { acadSchoolSearch: 'on' } });
    await expect(new (switchGuard())().canActivate(http).catch((e: unknown) => e)).resolves.toBeInstanceOf(NotFoundException);
  });
});
