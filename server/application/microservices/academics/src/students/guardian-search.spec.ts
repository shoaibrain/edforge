/**
 * ACAD-5.B02 (#1257.3, .6, .7; ADR-09) — the student list finds a child by a
 * guardian's name, and by a guardian's phone for callers who see guardian
 * contacts, with typed and stored numbers normalised alike. Each list
 * guardian carries `hasPhone`, never the number.
 */
import { StudentsService } from './students.service';
import { rosterMatchesSearch } from './student-search';
import { gatherGuardians, matchesSearch, phoneMatches, seesFullContact } from './guardian-directory';
import { studentListItemForRole } from '../common/mappers/student.mapper';

const g = (over: Record<string, unknown> = {}) => ({
  guardianId: 'g1', firstName: 'Kamala', lastName: 'Shrestha', relationship: 'mother', phone: '9801234567', isPrimary: true, canPickup: true, hasPortalAccess: false, ...over,
});
const student = (id: string, guardians: any[], over: Record<string, unknown> = {}) => ({
  studentId: id, firstName: 'Asha', lastName: 'Rai', studentNumber: `SN-${id}`, currentGradeLevel: '3', status: 'active',
  entityType: 'STUDENT', tenantId: 't', primarySchoolId: 'school', guardians, ...over,
}) as any;

describe('phoneMatches', () => {
  it.each([
    ['digits', '9801234567'],
    ['spaces and dashes', '980-123 4567'],
    ['a country code the stored number lacks', '+977 980-1234567'],
    ['a trailing part of seven digits', '1234567'],
  ])('matches %s', (_c, typed) => expect(phoneMatches('9801234567', typed)).toBe(true));

  it('matches a stored number with a country code from the bare number', () => {
    expect(phoneMatches('+977-9801234567', '9801234567')).toBe(true);
  });

  it('never matches fewer than 7 typed digits, a name, or no stored number', () => {
    expect(phoneMatches('9801234567', '980123')).toBe(false);
    expect(phoneMatches('9801234567', 'kamala')).toBe(false);
    expect(phoneMatches(undefined, '9801234567')).toBe(false);
    expect(phoneMatches('9801234567', '9809999999')).toBe(false);
  });
});

describe('seesFullContact', () => {
  it('office and leadership roles see contacts; teachers and portal readers do not', () => {
    expect(seesFullContact('Principal', 'User')).toBe(true);
    expect(seesFullContact(undefined, 'TenantAdmin')).toBe(true);
    expect(seesFullContact('Teacher', 'User')).toBe(false);
    expect(seesFullContact('Parent', 'User')).toBe(false);
  });
});

describe('guardian directory search normalises a formatted phone (CORE-11.B05 reuse)', () => {
  it('finds the guardian by "+977 980-123-4567"', () => {
    const [entry] = gatherGuardians('t', [student('s1', [g()])]);
    expect(matchesSearch(entry, '+977 980-123-4567')).toBe(true);
    expect(matchesSearch(entry, 'kamala')).toBe(true);
    expect(matchesSearch(entry, '+977 981-000-0000')).toBe(false);
  });

  it('a reader who sees contacts masked cannot find a guardian by phone or email, only by name (ACAD-REVIEW-57)', () => {
    const [entry] = gatherGuardians('t', [student('s1', [g({ email: 'kamala@example.test' })])]);
    expect(matchesSearch(entry, '+977 980-123-4567', false)).toBe(false);
    expect(matchesSearch(entry, '9801234567', false)).toBe(false);
    expect(matchesSearch(entry, 'example.test', false)).toBe(false);
    expect(matchesSearch(entry, 'kamala', false)).toBe(true);
    expect(matchesSearch(entry, 'example.test', true)).toBe(true);
  });
});

describe('rosterMatchesSearch', () => {
  const s = student('s1', [g(), g({ guardianId: 'g2', firstName: 'Bikash', lastName: 'Rai', phone: undefined, alternatePhone: '01-4412345' })]);

  it('matches the student as before', () => {
    expect(rosterMatchesSearch(s, 'asha rai', { phones: false })).toBe(true);
  });

  it('matches a guardian given name, surname or full name', () => {
    expect(rosterMatchesSearch(s, 'kamala', { phones: false })).toBe(true);
    expect(rosterMatchesSearch(s, 'shrestha', { phones: false })).toBe(true);
    expect(rosterMatchesSearch(s, 'kamala shrestha', { phones: false })).toBe(true);
  });

  it('matches a guardian phone or alternate phone only when phones are allowed', () => {
    expect(rosterMatchesSearch(s, '980-123-4567', { phones: true })).toBe(true);
    expect(rosterMatchesSearch(s, '014412345', { phones: true })).toBe(true);
    expect(rosterMatchesSearch(s, '980-123-4567', { phones: false })).toBe(false);
  });

  it('a student with no guardians does not fail', () => {
    expect(rosterMatchesSearch(student('s2', undefined as any), 'kamala', { phones: true })).toBe(false);
  });
});

describe('list guardian hasPhone', () => {
  it('is true for a phone or alternate phone, false for none or too few digits, and never carries the number', () => {
    const item = studentListItemForRole(student('s1', [
      g(), g({ guardianId: 'g2', phone: undefined, alternatePhone: '01-4412345' }), g({ guardianId: 'g3', phone: '123' }), g({ guardianId: 'g4', phone: undefined }),
    ]), 'Principal');
    expect(item.guardians!.map((x) => x.hasPhone)).toEqual([true, true, false, false]);
    for (const x of item.guardians!) {
      expect(x).not.toHaveProperty('phone');
      expect(x).not.toHaveProperty('alternatePhone');
    }
  });
});

describe('StudentsService.listStudents guardian search', () => {
  const sibling1 = student('s1', [g()]);
  const sibling2 = student('s2', [g({ guardianId: 'g9' })], { firstName: 'Bina' });
  const other = student('s3', [g({ guardianId: 'g5', firstName: 'Hari', lastName: 'Gurung', phone: '9812222222' })], { firstName: 'Ram', lastName: 'Gurung' });

  function build(scope: any, contextRole = 'User') {
    const ddb: any = {
      getClient: jest.fn().mockResolvedValue({}),
      queryGSI: jest.fn().mockResolvedValue({ items: [sibling1, sibling2, other], hasMore: false }),
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) => [sibling1, sibling2, other].find((x) => key.endsWith(x.studentId))),
    };
    const dataScope: any = { resolveScope: jest.fn().mockResolvedValue(scope) };
    const svc = new (StudentsService as any)(ddb, {}, {}, {}, dataScope, {}, {}, {}, {}) as StudentsService;
    return (search: string) => svc.listStudents('school', { tenantId: 't', userId: 'reader', jwtToken: 'j', role: contextRole } as any, 50, undefined, { search });
  }
  const ids = (res: any) => res.items.map((x: any) => x.studentId);

  it('office staff find both siblings by their shared guardian phone, typed with a country code', async () => {
    const list = build({ type: 'school', role: 'Staff' });
    expect(ids(await list('+977 980 123 4567'))).toEqual(['s1', 's2']);
  });

  it('a teacher finds by guardian name but not by guardian phone', async () => {
    const list = build({ type: 'section', role: 'Teacher', studentIds: ['s1', 's2', 's3'] });
    expect(ids(await list('gurung hari'))).toEqual([]);
    expect(ids(await list('hari gurung'))).toEqual(['s3']);
    expect(ids(await list('9812222222'))).toEqual([]);
  });

  it('a portal reader cannot search by phone and does not learn whether a restricted co-guardian has one', async () => {
    sibling1.guardians = [g({ userId: 'reader' }), g({ guardianId: 'g2', firstName: 'Dev', contactRestricted: true })];
    const list = build({ type: 'student', role: 'Parent', studentIds: ['s1'] });
    expect(ids(await list('9801234567'))).toEqual([]);
    const res = await list('asha');
    expect(res.items[0].guardians!.map((x: any) => x.hasPhone)).toEqual([true, undefined]);
  });
});
