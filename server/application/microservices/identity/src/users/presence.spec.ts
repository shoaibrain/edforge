import { presenceBand, visibleUsers, type SchoolMember } from './presence';

const NOW = Date.parse('2026-12-15T10:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000;
const DAY = 86_400_000;

describe('presenceBand', () => {
  it.each([
    [undefined, 'never'],
    ['not-a-date', 'never'],
    [ago(5 * MIN), 'today'],
    [ago(23 * 60 * MIN), 'today'],
    [ago(2 * DAY), 'week'],
    [ago(6 * DAY), 'week'],
    [ago(8 * DAY), 'older'],
  ])('%s -> %s', (seen, band) => {
    expect(presenceBand(seen, NOW)).toBe(band);
  });
});

describe('visibleUsers', () => {
  const S1 = 's1';
  const S2 = 's2';
  const members: SchoolMember[] = [
    { userId: 'principal', schoolId: S1, roles: ['Principal'] },
    { userId: 'teacher-a', schoolId: S1, roles: ['Teacher'] },
    { userId: 'teacher-b', schoolId: S1, roles: ['Teacher'] },
    { userId: 'accountant', schoolId: S1, roles: ['Accountant'] },
    { userId: 'parent', schoolId: S1, roles: ['Parent'] },
    { userId: 'student', schoolId: S1, roles: ['Student'] },
    { userId: 'other-school-teacher', schoolId: S2, roles: ['Teacher'] },
  ];
  const roles = (r: Record<string, string[]>) => new Map(Object.entries(r));
  const sorted = (m: Map<string, string>) => [...m.keys()].sort();

  it('a principal sees everyone at their school, portal users included, and no one elsewhere', () => {
    expect(sorted(visibleUsers('principal', roles({ [S1]: ['Principal'] }), members, new Set()))).toEqual(
      ['accountant', 'parent', 'student', 'teacher-a', 'teacher-b'],
    );
  });

  it('a teacher sees colleagues only: no parents, no students, no other school', () => {
    expect(sorted(visibleUsers('teacher-a', roles({ [S1]: ['Teacher'] }), members, new Set()))).toEqual(
      ['accountant', 'principal', 'teacher-b'],
    );
  });

  it('a colleague who hid their presence disappears for staff but not for the principal', () => {
    const hidden = new Set(['teacher-b']);
    expect(visibleUsers('teacher-a', roles({ [S1]: ['Teacher'] }), members, hidden).has('teacher-b')).toBe(false);
    expect(visibleUsers('principal', roles({ [S1]: ['Principal'] }), members, hidden).has('teacher-b')).toBe(true);
  });

  it('a parent or student sees no one', () => {
    expect(visibleUsers('parent', roles({ [S1]: ['Parent'] }), members, new Set()).size).toBe(0);
    expect(visibleUsers('student', roles({ [S1]: ['Student'] }), members, new Set()).size).toBe(0);
  });

  it('a teacher sees only the parents and students they ask for, coarsely; other staff never do', () => {
    const asked = new Set(['parent']);
    const t = visibleUsers('teacher-a', roles({ [S1]: ['Teacher'] }), members, new Set(), asked);
    expect([...t.entries()]).toEqual([['parent', 'coarse']]);
    expect(visibleUsers('teacher-a', roles({ [S1]: ['Teacher'] }), members, new Set()).has('parent')).toBe(false);
    expect(visibleUsers('accountant', roles({ [S1]: ['Accountant'] }), members, new Set(), asked).size).toBe(0);
  });

  it('a hidden parent or student is not shown to a teacher, but still is to the principal', () => {
    const hidden = new Set(['parent', 'student', 'teacher-b']);
    const asked = new Set(['parent', 'student', 'teacher-b']);
    expect(visibleUsers('teacher-a', roles({ [S1]: ['Teacher'] }), members, hidden, asked).size).toBe(0);
    expect(sorted(visibleUsers('principal', roles({ [S1]: ['Principal'] }), members, hidden, asked))).toEqual(['parent', 'student', 'teacher-b']);
  });

  it('a principal asking by id sees just those people, exactly', () => {
    const p = visibleUsers('principal', roles({ [S1]: ['Principal'] }), members, new Set(), new Set(['parent', 'teacher-a', 'other-school-teacher']));
    expect([...p.entries()].sort()).toEqual([['parent', 'exact'], ['teacher-a', 'exact']]);
  });

  it('a teacher cannot reach a portal user at a school where they do not teach', () => {
    const t = visibleUsers('teacher-a', roles({ [S2]: ['Teacher'] }), members, new Set(), new Set(['parent']));
    expect(t.size).toBe(0);
  });

  it('a person with no role at a school sees no one there', () => {
    expect(visibleUsers('teacher-a', roles({ [S2]: ['Teacher'] }), members, new Set()).has('teacher-b')).toBe(false);
  });
});

import { UsersService } from './users.service';

describe('UsersService.presence', () => {
  const T = 't1';
  const S1 = 's1';
  const seen = (mins: number) => new Date(Date.now() - mins * MIN).toISOString();
  const users = [
    { userId: 'admin', entityType: 'USER', lastSeenAt: seen(1) },
    { userId: 'teacher-a', entityType: 'USER', lastSeenAt: seen(2) },
    { userId: 'teacher-b', entityType: 'USER', lastSeenAt: seen(30), presenceHidden: true },
    { userId: 'accountant', entityType: 'USER' },
    { userId: 'parent', entityType: 'USER', lastSeenAt: seen(5) },
  ];
  const roleRows = [
    { userId: 'teacher-a', schoolId: S1, role: 'Teacher', isActive: true },
    { userId: 'teacher-b', schoolId: S1, role: 'Teacher', isActive: true },
    { userId: 'accountant', schoolId: S1, role: 'Accountant', isActive: true },
    { userId: 'parent', schoolId: S1, role: 'Parent', isActive: true },
  ];
  const svc = () => {
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      query: jest.fn(async (_c: unknown, _t: string, prefix: string) => {
        if (prefix === 'USER#') return { items: users, hasMore: false };
        const uid = /^USER#(.+)#ROLE#$/.exec(prefix)?.[1];
        return { items: roleRows.filter((r) => r.userId === uid), hasMore: false };
      }),
      queryGSI: jest.fn(async () => ({ items: roleRows, hasMore: false })),
    };
    return new (UsersService as any)(ddb, {}, {}, {}, {}, {}, {}) as UsersService;
  };
  const ctx = (userId: string) => ({ tenantId: T, userId, jwtToken: 'j' }) as never;

  it('an admin sees every other user, with a band', async () => {
    const out = await svc().presence(ctx('admin'), true);
    expect(out.items.map((i) => i.userId).sort()).toEqual(['accountant', 'parent', 'teacher-a', 'teacher-b']);
    expect(out.items.find((i) => i.userId === 'accountant')).toEqual({ userId: 'accountant', band: 'never' });
    expect(out.items.find((i) => i.userId === 'teacher-a')?.band).toBe('today');
  });

  it('a teacher sees staff colleagues who have not hidden, and no parents', async () => {
    const out = await svc().presence(ctx('teacher-a'), false);
    expect(out.items.map((i) => i.userId)).toEqual(['accountant']);
  });

  it('a teacher asking for a parent by id gets a band, no time, flagged coarse', async () => {
    const out = await svc().presence(ctx('teacher-a'), false, ['parent']);
    expect(out.items).toEqual([{ userId: 'parent', band: 'today', coarse: true }]);
  });

  it('a teacher asking for colleagues by id gets just those colleagues', async () => {
    const out = await svc().presence(ctx('teacher-a'), false, ['accountant', 'teacher-b']);
    expect(out.items.map((i) => i.userId)).toEqual(['accountant']);
  });

  it('a parent sees no one', async () => {
    const out = await svc().presence(ctx('parent'), false);
    expect(out.items).toEqual([]);
  });
});
