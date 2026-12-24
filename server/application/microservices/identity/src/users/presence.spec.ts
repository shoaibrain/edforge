import { activityBand, presenceBand, visibleUsers, type SchoolMember } from './presence';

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

describe('activityBand', () => {
  it.each([
    [undefined, 'earlier'],
    ['not-a-date', 'earlier'],
    [ago(MIN), 'now'],
    [ago(2 * MIN + 59_000), 'now'],
    [ago(3 * MIN), 'today'],
    [ago(9 * 60 * MIN), 'today'],
    [ago(11 * 60 * MIN), 'yesterday'],
    [ago(DAY + 9 * 60 * MIN), 'yesterday'],
    [ago(DAY + 11 * 60 * MIN), 'earlier'],
  ])('UTC: %s -> %s', (seen, band) => {
    expect(activityBand(seen, NOW)).toBe(band);
  });

  it('days are the school\'s calendar days, not UTC days', () => {
    const now = Date.parse('2026-12-15T20:00:00.000Z');
    const seen = '2026-12-15T17:00:00.000Z';
    expect(activityBand(seen, now)).toBe('today');
    expect(activityBand(seen, now, 'Asia/Kathmandu')).toBe('yesterday');
    expect(activityBand('2026-12-15T19:00:00.000Z', now, 'Asia/Kathmandu')).toBe('today');
  });

  it('an unknown zone reads as UTC', () => {
    expect(activityBand(ago(11 * 60 * MIN), NOW, 'Not/AZone')).toBe('yesterday');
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

  it('a teacher sees colleagues only, coarsely: no parents, no students, no other school', () => {
    const t = visibleUsers('teacher-a', roles({ [S1]: ['Teacher'] }), members, new Set());
    expect([...t.entries()].sort()).toEqual([
      ['accountant', 'coarse'],
      ['principal', 'coarse'],
      ['teacher-b', 'coarse'],
    ]);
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

  it('a principal or vice principal asking by id sees just those people, exactly', () => {
    const p = visibleUsers('principal', roles({ [S1]: ['Principal'] }), members, new Set(), new Set(['parent', 'teacher-a', 'other-school-teacher']));
    expect([...p.entries()].sort()).toEqual([['parent', 'exact'], ['teacher-a', 'exact']]);
    const vp = visibleUsers('vp', roles({ [S1]: ['VicePrincipal'] }), members, new Set(), new Set(['teacher-a']));
    expect([...vp.entries()]).toEqual([['teacher-a', 'exact']]);
  });

  it('keeps exact visibility when caller leads one shared school and teaches at another', () => {
    const multiSchoolMembers: SchoolMember[] = [
      { userId: 'dual-colleague', schoolId: S2, roles: ['Teacher'] },
      { userId: 'dual-colleague', schoolId: S1, roles: ['Teacher'] },
      { userId: 's1-only-colleague', schoolId: S1, roles: ['Teacher'] },
    ];
    const m = visibleUsers(
      'caller',
      roles({ [S1]: ['Teacher'], [S2]: ['Principal'] }),
      multiSchoolMembers,
      new Set(),
    );
    expect([...m.entries()].sort()).toEqual([
      ['dual-colleague', 'exact'],
      ['s1-only-colleague', 'coarse'],
    ]);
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
    { userId: 'principal', entityType: 'USER', lastSeenAt: seen(3) },
    { userId: 'vp', entityType: 'USER', lastSeenAt: seen(4) },
    { userId: 'teacher-a', entityType: 'USER', lastSeenAt: seen(2) },
    { userId: 'teacher-b', entityType: 'USER', lastSeenAt: seen(30), presenceHidden: true },
    { userId: 'accountant', entityType: 'USER' },
    { userId: 'parent', entityType: 'USER', lastSeenAt: seen(5) },
  ];
  const roleRows = [
    { userId: 'principal', schoolId: S1, role: 'Principal', isActive: true },
    { userId: 'vp', schoolId: S1, role: 'VicePrincipal', isActive: true },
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
  const savedFlags = process.env.CORE_FLAGS_JSON;
  beforeEach(() => { process.env.CORE_FLAGS_JSON = '{}'; });
  afterAll(() => {
    if (savedFlags === undefined) delete process.env.CORE_FLAGS_JSON;
    else process.env.CORE_FLAGS_JSON = savedFlags;
  });

  it('an admin sees every other user, with exact lastSeenAt and a band', async () => {
    const out = await svc().presence(ctx('admin'), true);
    expect(out.items.map((i) => i.userId).sort()).toEqual(['accountant', 'parent', 'principal', 'teacher-a', 'teacher-b', 'vp']);
    expect(out.items.find((i) => i.userId === 'accountant')).toEqual({ userId: 'accountant', band: 'never' });
    const ta = out.items.find((i) => i.userId === 'teacher-a');
    expect(ta?.band).toBe('today');
    expect(typeof ta?.lastSeenAt).toBe('string');
    expect(ta?.coarse).toBeUndefined();
  });

  it('a principal and vice principal see exact lastSeenAt for school colleagues and hidden users', async () => {
    const pOut = await svc().presence(ctx('principal'), false);
    const ta = pOut.items.find((i) => i.userId === 'teacher-a');
    expect(typeof ta?.lastSeenAt).toBe('string');
    expect(ta?.coarse).toBeUndefined();
    expect(pOut.items.some((i) => i.userId === 'teacher-b')).toBe(true);

    const vpOut = await svc().presence(ctx('vp'), false);
    const vpTa = vpOut.items.find((i) => i.userId === 'teacher-a');
    expect(typeof vpTa?.lastSeenAt).toBe('string');
    expect(vpTa?.coarse).toBeUndefined();
  });

  it('a teacher sees staff colleagues coarsely with lastSeenAt omitted, and no parents', async () => {
    const out = await svc().presence(ctx('teacher-a'), false);
    expect(out.items.map((i) => i.userId).sort()).toEqual(['accountant', 'principal', 'vp']);
    for (const item of out.items) {
      expect('lastSeenAt' in item).toBe(false);
      expect(item.coarse).toBe(true);
    }
    expect(out.items.find((i) => i.userId === 'principal')).toEqual({ userId: 'principal', band: 'today', coarse: true });
    expect(out.items.find((i) => i.userId === 'accountant')).toEqual({ userId: 'accountant', band: 'never', coarse: true });
  });

  it('non-leader staff (accountant) also sees colleagues coarsely with lastSeenAt omitted', async () => {
    const out = await svc().presence(ctx('accountant'), false);
    const ta = out.items.find((i) => i.userId === 'teacher-a');
    expect(ta).toEqual({ userId: 'teacher-a', band: 'today', coarse: true });
    expect('lastSeenAt' in ta!).toBe(false);
  });

  it('a teacher asking for a parent by id gets a band, no time, flagged coarse', async () => {
    const out = await svc().presence(ctx('teacher-a'), false, ['parent']);
    expect(out.items).toEqual([{ userId: 'parent', band: 'today', coarse: true }]);
    expect('lastSeenAt' in out.items[0]).toBe(false);
  });

  it('a teacher asking for colleagues by id gets just those colleagues coarsely without lastSeenAt', async () => {
    const out = await svc().presence(ctx('teacher-a'), false, ['principal', 'accountant', 'teacher-b']);
    expect(out.items).toEqual([
      { userId: 'principal', band: 'today', coarse: true },
      { userId: 'accountant', band: 'never', coarse: true },
    ]);
  });

  it('a parent sees no one', async () => {
    const out = await svc().presence(ctx('parent'), false);
    expect(out.items).toEqual([]);
  });

  describe('acadCoarseActivity', () => {
    const flagOn = (tenantId = T) => {
      process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { [`acadCoarseActivity@tenant:${tenantId}`]: 'on' } });
    };
    const word = (userId: string, timeZone?: string) => activityBand(users.find((u) => u.userId === userId)!.lastSeenAt, Date.now(), timeZone);
    const withTimeZone = (timeZone?: string) => {
      const s = svc() as unknown as { dynamoDBClient: Record<string, unknown> };
      s.dynamoDBClient.getItem = jest.fn().mockResolvedValue(timeZone ? { regional: { defaultTimezone: timeZone } } : undefined);
      return s as unknown as UsersService;
    };

    it('off: no activityBand, and the caller\'s own row never appears', async () => {
      const out = await svc().presence(ctx('teacher-a'), false, ['principal', 'teacher-a']);
      expect(out.items).toEqual([{ userId: 'principal', band: 'today', coarse: true }]);
      const admin = await svc().presence(ctx('admin'), true);
      expect(admin.items.some((i) => 'activityBand' in i)).toBe(false);
      expect(admin.items.some((i) => i.userId === 'admin')).toBe(false);
    });

    it('on for another tenant only: unchanged here', async () => {
      flagOn('other-tenant');
      const out = await svc().presence(ctx('teacher-a'), false);
      expect(out.items.some((i) => 'activityBand' in i)).toBe(false);
    });

    it('a peer gets the activity word and still no lastSeenAt', async () => {
      flagOn();
      const out = await withTimeZone('Asia/Kathmandu').presence(ctx('teacher-a'), false);
      expect(out.items.map((i) => i.userId).sort()).toEqual(['accountant', 'principal', 'vp']);
      for (const item of out.items) expect('lastSeenAt' in item).toBe(false);
      expect(out.items.find((i) => i.userId === 'principal')).toEqual({ userId: 'principal', band: 'today', coarse: true, activityBand: word('principal', 'Asia/Kathmandu') });
      expect(out.items.find((i) => i.userId === 'accountant')).toEqual({ userId: 'accountant', band: 'never', coarse: true, activityBand: 'earlier' });
    });

    it('a principal, a vice principal and the tenant admin keep lastSeenAt and also get the word', async () => {
      flagOn();
      for (const [who, isAdmin] of [['principal', false], ['vp', false], ['admin', true]] as const) {
        const out = await withTimeZone().presence(ctx(who), isAdmin);
        const ta = out.items.find((i) => i.userId === 'teacher-a');
        expect(typeof ta?.lastSeenAt).toBe('string');
        expect(ta?.activityBand).toBe('now');
        expect(ta?.coarse).toBeUndefined();
        const hiddenTeacher = out.items.find((i) => i.userId === 'teacher-b');
        expect(hiddenTeacher?.activityBand).toBe(word('teacher-b'));
      }
    });

    it('a person asking for their own id gets their own exact lastSeenAt', async () => {
      flagOn();
      const teacher = await withTimeZone().presence(ctx('teacher-a'), false, ['teacher-a', 'principal']);
      expect(teacher.items.find((i) => i.userId === 'teacher-a')).toEqual({
        userId: 'teacher-a', lastSeenAt: users.find((u) => u.userId === 'teacher-a')!.lastSeenAt, band: 'today', activityBand: 'now',
      });
      expect('lastSeenAt' in teacher.items.find((i) => i.userId === 'principal')!).toBe(false);
      const parent = await withTimeZone().presence(ctx('parent'), false, ['parent', 'teacher-a']);
      expect(parent.items).toEqual([{ userId: 'parent', lastSeenAt: users.find((u) => u.userId === 'parent')!.lastSeenAt, band: 'today', activityBand: word('parent') }]);
      const admin = await withTimeZone().presence(ctx('admin'), true, ['admin']);
      expect(admin.items).toEqual([expect.objectContaining({ userId: 'admin', lastSeenAt: expect.any(String) })]);
    });

    it('a parent not asking for themselves still sees no one', async () => {
      flagOn();
      expect((await withTimeZone().presence(ctx('parent'), false)).items).toEqual([]);
    });

    it('a timezone read failure falls back to UTC instead of failing the read', async () => {
      flagOn();
      const s = svc() as unknown as { dynamoDBClient: Record<string, unknown> };
      s.dynamoDBClient.getItem = jest.fn().mockRejectedValue(new Error('boom'));
      const out = await (s as unknown as UsersService).presence(ctx('teacher-a'), false);
      expect(out.items.find((i) => i.userId === 'principal')?.activityBand).toBe(word('principal'));
    });
  });
});
