/**
 * R4B-9 — calendar subscription feeds: create / rotate / revoke on the
 * caller's JWT; the token is stored only as its SHA-256 and never listed; the
 * feed answers 404 (null) for a bad, unknown or revoked token, a user who lost
 * their role at the school, and an archived school.
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { CALFEED_PARTITION, CalendarFeedsService, hashToken } from './calendar-feeds.service';

const T = '11111111-1111-1111-1111-111111111111';
const SCHOOL = 'sch-1';
const NOW = new Date('2026-12-08T00:00:00Z');

function fakeDb() {
  const rows = new Map<string, Record<string, any>>();
  const k = (pk: string, sk: string) => `${pk}|${sk}`;
  const writes: Array<{ client: string; pk: string; sk: string }> = [];
  const db = {
    rows,
    writes,
    put: (row: Record<string, any>) => rows.set(k(row.tenantId, row.entityKey), { ...row }),
    getClient: jest.fn(async () => 'tenant'),
    getSystemClient: jest.fn(() => 'system'),
    getItem: jest.fn(async (_c: string, pk: string, sk: string) => (rows.has(k(pk, sk)) ? { ...rows.get(k(pk, sk)) } : null)),
    putItem: jest.fn(async (client: string, item: Record<string, any>, condition?: string) => {
      if (condition === 'attribute_not_exists(entityKey)' && rows.has(k(item.tenantId, item.entityKey))) throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
      writes.push({ client, pk: item.tenantId, sk: item.entityKey });
      rows.set(k(item.tenantId, item.entityKey), { ...item });
    }),
    updateItem: jest.fn(async (client: string, pk: string, sk: string, _expr: string, values: Record<string, any>, condition?: string) => {
      const row = rows.get(k(pk, sk));
      if (!row && condition) throw Object.assign(new Error('missing'), { name: 'ConditionalCheckFailedException' });
      writes.push({ client, pk, sk });
      rows.set(k(pk, sk), { ...(row ?? { tenantId: pk, entityKey: sk }), revokedAt: values[':now'] ?? values[':at'] });
      return rows.get(k(pk, sk));
    }),
    query: jest.fn(async (_c: string, pk: string, prefix: string) => ({
      items: [...rows.values()].filter((r) => r.tenantId === pk && String(r.entityKey).startsWith(prefix)),
      hasMore: false,
    })),
    queryKeyRange: jest.fn(async (_c: string, pk: string, from: string, to: string) => ({
      items: [...rows.values()].filter((r) => r.tenantId === pk && r.entityKey >= from && r.entityKey <= to),
    })),
  };
  return db;
}

const ctx = (extra: Record<string, unknown> = {}) => ({ userId: 'u1', tenantId: T, email: 'e', globalRole: 'User', jwtToken: 'jwt', ...extra }) as any;

function seed(db: ReturnType<typeof fakeDb>, opts: { role?: Record<string, any> | null; user?: Record<string, any>; school?: Record<string, any> | null } = {}) {
  db.put({ tenantId: T, entityKey: 'USER#u1', entityType: 'USER', userId: 'u1', globalRole: 'User', status: 'active', ...opts.user });
  if (opts.role !== null) db.put({ tenantId: T, entityKey: `USER#u1#ROLE#${SCHOOL}`, entityType: 'ROLE_ASSIGNMENT', userId: 'u1', schoolId: SCHOOL, role: 'Teacher', isActive: true, ...opts.role });
  if (opts.school !== null) db.put({ tenantId: T, entityKey: `SCHOOL#${SCHOOL}`, entityType: 'SCHOOL', schoolId: SCHOOL, name: 'Saraswati School', status: 'active', ...opts.school });
}

describe('CalendarFeedsService — create, rotate, revoke, list', () => {
  it('creates a feed: a 43-character base64url token returned once, only its SHA-256 stored, in the global partition by the function role', async () => {
    const db = fakeDb();
    seed(db);
    const svc = new CalendarFeedsService(db as any);
    const out = await svc.createOrRotate(SCHOOL, ctx());
    expect(out.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(out.feedUrl).toBe(`/calendar-feeds/${out.token}.ics`);
    const tokenRow = db.rows.get(`${CALFEED_PARTITION}|TOKEN#${hashToken(out.token)}`);
    expect(tokenRow).toMatchObject({ feedTenantId: T, schoolId: SCHOOL, userId: 'u1', entityType: 'CALENDAR_FEED_TOKEN' });
    expect(tokenRow?.revokedAt).toBeUndefined();
    expect(db.writes.find((w) => w.pk === CALFEED_PARTITION)?.client).toBe('system');
    expect(db.writes.find((w) => w.pk === T)?.client).toBe('tenant');
    expect(JSON.stringify([...db.rows.values()])).not.toContain(out.token);
  });

  it('lists my feeds without the token or its hash', async () => {
    const db = fakeDb();
    seed(db);
    const svc = new CalendarFeedsService(db as any);
    const { token } = await svc.createOrRotate(SCHOOL, ctx());
    const list = await svc.list(ctx());
    expect(list).toEqual([{ schoolId: SCHOOL, createdAt: expect.any(String), lastRotatedAt: null }]);
    expect(JSON.stringify(list)).not.toContain(token);
    expect(JSON.stringify(list)).not.toContain(hashToken(token));
  });

  it('rotating revokes the old address, keeps createdAt and sets lastRotatedAt', async () => {
    const db = fakeDb();
    seed(db);
    const svc = new CalendarFeedsService(db as any);
    const first = await svc.createOrRotate(SCHOOL, ctx());
    const second = await svc.createOrRotate(SCHOOL, ctx());
    expect(second.token).not.toBe(first.token);
    expect(db.rows.get(`${CALFEED_PARTITION}|TOKEN#${hashToken(first.token)}`)?.revokedAt).toEqual(expect.any(String));
    expect(await svc.render(`${first.token}.ics`, NOW)).toBeNull();
    expect(await svc.render(`${second.token}.ics`, NOW)).toContain('BEGIN:VCALENDAR');
    const [item] = await svc.list(ctx());
    expect(item.lastRotatedAt).toEqual(expect.any(String));
    expect(item.createdAt <= String(item.lastRotatedAt)).toBe(true);
  });

  it('revoking stops the feed and removes it from the list; revoking again is a no-op', async () => {
    const db = fakeDb();
    seed(db);
    const svc = new CalendarFeedsService(db as any);
    const { token } = await svc.createOrRotate(SCHOOL, ctx());
    await svc.revoke(SCHOOL, ctx());
    expect(await svc.render(`${token}.ics`, NOW)).toBeNull();
    expect(await svc.list(ctx())).toEqual([]);
    await expect(svc.revoke(SCHOOL, ctx())).resolves.toBeUndefined();
  });

  it('refuses a caller with no active role at the school; lets a TenantAdmin through', async () => {
    const db = fakeDb();
    seed(db, { role: { isActive: false } });
    const svc = new CalendarFeedsService(db as any);
    await expect(svc.createOrRotate(SCHOOL, ctx())).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.createOrRotate(SCHOOL, ctx({ globalRole: 'TenantAdmin' }))).resolves.toHaveProperty('token');
  });

  it('refuses an archived or missing school', async () => {
    const db = fakeDb();
    seed(db, { school: { status: 'archived' } });
    await expect(new CalendarFeedsService(db as any).createOrRotate(SCHOOL, ctx())).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('CalendarFeedsService.render — the feed', () => {
  async function withFeed(opts: Parameters<typeof seed>[1] = {}) {
    const db = fakeDb();
    seed(db);
    const svc = new CalendarFeedsService(db as any);
    const { token } = await svc.createOrRotate(SCHOOL, ctx());
    if (opts.role !== undefined) {
      if (opts.role === null) db.rows.delete(`${T}|USER#u1#ROLE#${SCHOOL}`);
      else db.put({ ...db.rows.get(`${T}|USER#u1#ROLE#${SCHOOL}`)!, ...opts.role });
    }
    if (opts.user) db.put({ ...db.rows.get(`${T}|USER#u1`)!, ...opts.user });
    if (opts.school) db.put({ ...db.rows.get(`${T}|SCHOOL#${SCHOOL}`)!, ...opts.school });
    return { db, svc, token };
  }

  it.each([
    ['not .ics', (t: string) => t],
    ['too short', (t: string) => `${t.slice(1)}.ics`],
    ['bad characters', (t: string) => `${t.slice(1)}+.ics`],
    ['path traversal', () => '../../etc/passwd.ics'],
  ])('a malformed segment (%s) is not found without a lookup', async (_label, mk) => {
    const { db, svc, token } = await withFeed();
    db.getItem.mockClear();
    expect(await svc.render(mk(token), NOW)).toBeNull();
    expect(db.getItem).not.toHaveBeenCalled();
  });

  it('an unknown well-formed token is not found', async () => {
    const { svc } = await withFeed();
    expect(await svc.render(`${'A'.repeat(43)}.ics`, NOW)).toBeNull();
  });

  it.each([
    ['the role was deactivated', { role: { isActive: false } }],
    ['the role expired', { role: { expiresAt: '2026-12-01T00:00:00Z' } }],
    ['the role was removed', { role: null }],
    ['the user was deactivated', { user: { status: 'inactive' } }],
    ['the school was archived', { school: { status: 'archived' } }],
  ])('is not found once %s', async (_label, opts) => {
    const { svc, token } = await withFeed(opts as any);
    expect(await svc.render(`${token}.ics`, NOW)).toBeNull();
  });

  it('still answers a TenantAdmin with no school role', async () => {
    const { svc, token } = await withFeed({ role: null, user: { globalRole: 'TenantAdmin' } });
    expect(await svc.render(`${token}.ics`, NOW)).toContain('X-WR-CALNAME:Saraswati School');
  });

  it('carries terms, exam windows, blocks, holidays and named days in -30..+365 days, and no student or staff data', async () => {
    const { db, svc, token } = await withFeed();
    const sk = (s: string) => `SCHOOL#${SCHOOL}#${s}`;
    db.put({ tenantId: T, entityKey: sk('YEAR#y1'), entityType: 'ACADEMIC_YEAR', yearId: 'y1' });
    db.put({ tenantId: T, entityKey: sk('YEAR#y1#TERM#t1'), entityType: 'TERM', termId: 't1', name: 'Term 2', startDate: '2026-08-16', endDate: '2026-12-15', examStartDate: '2026-12-01', examEndDate: '2026-12-10', isActive: true });
    db.put({ tenantId: T, entityKey: sk('YEAR#y1#TERM#t0'), entityType: 'TERM', termId: 't0', name: 'Deleted', startDate: '2026-08-16', endDate: '2026-12-15', isActive: false });
    db.put({ tenantId: T, entityKey: sk('YEAR#y1#HOLIDAY#2027-01-15'), entityType: 'HOLIDAY', holidayId: 'h1', name: 'Maghe Sankranti', date: '2027-01-15' });
    db.put({ tenantId: T, entityKey: sk('BLOCK#b1'), entityType: 'CALENDARBLOCK', blockId: 'b1', blockName: 'Winter break', blockDescriptor: 'school_vacation', startDate: '2026-12-25', endDate: '2027-01-05' });
    db.put({ tenantId: T, entityKey: sk('BLOCK#b0'), entityType: 'CALENDARBLOCK', blockId: 'b0', blockName: 'Too old', blockDescriptor: 'other', startDate: '2026-01-01', endDate: '2026-01-05' });
    db.put({ tenantId: T, entityKey: sk('DATE#2026-12-20'), entityType: 'CALENDARDATE', date: '2026-12-20', isHoliday: false, calendarEvents: [{ eventType: 'school_program', description: 'Parents, day; prize' }], notes: 'PRIVATE NOTE' });
    db.put({ tenantId: T, entityKey: sk('DATE#2026-12-21'), entityType: 'CALENDARDATE', date: '2026-12-21', isHoliday: false, calendarEvents: [{ eventType: 'instructional_day' }] });
    db.put({ tenantId: T, entityKey: sk('DATE#2026-12-26'), entityType: 'CALENDARDATE', date: '2026-12-26', blockId: 'b1', isHoliday: true, calendarEvents: [{ eventType: 'break' }] });
    db.put({ tenantId: T, entityKey: sk('DATE#2026-12-02'), entityType: 'CALENDARDATE', date: '2026-12-02', calendarEvents: [{ eventType: 'exam_window', sourceTermId: 't1' }] });
    db.put({ tenantId: T, entityKey: `STUDENT#st1`, entityType: 'STUDENT', firstName: 'Ram' });

    const ics = (await svc.render(`${token}.ics`, NOW))!;
    const summaries = ics.split('\r\n').filter((l) => l.startsWith('SUMMARY:')).map((l) => l.slice(8));
    expect(summaries).toEqual(['Term 2', 'Exams: Term 2', 'Parents\\, day\\; prize', 'Winter break', 'Maghe Sankranti']);
    expect(ics).toContain('UID:term-t1@edforge');
    expect(ics).toContain('UID:exam-window-t1@edforge');
    expect(ics).toContain('UID:block-b1@edforge');
    expect(ics).toContain('UID:holiday-h1@edforge');
    expect(ics).not.toContain('PRIVATE NOTE');
    expect(ics).not.toContain('Ram');
    expect(ics).not.toContain('Too old');
    expect(db.queryKeyRange).toHaveBeenCalledWith('system', T, sk('DATE#2026-11-08'), sk('DATE#2027-12-08'), expect.anything());
  });

  it('applies the calendar audience filter for a parent or student, and none for a teacher', async () => {
    const sk = (x: string) => `SCHOOL#${SCHOOL}#${x}`;
    const day = (db: ReturnType<typeof fakeDb>) => db.put({
      tenantId: T, entityKey: sk('DATE#2026-12-20'), entityType: 'CALENDARDATE', date: '2026-12-20', isHoliday: false,
      calendarEvents: [
        { eventType: 'school_program', description: 'Science fair', audience: 'all' },
        { eventType: 'other', description: 'Staff meeting', audience: 'faculty' },
        { eventType: 'in_service', description: 'Training day' },
        { eventType: 'school_program', description: 'Parents evening', audience: 'parents' },
      ],
    });
    const summaries = (ics: string | null) => ics!.split('\r\n').filter((l) => l.startsWith('SUMMARY:')).map((l) => l.slice(8));
    for (const [role, expected] of [
      ['Teacher', ['Science fair', 'Staff meeting', 'Training day', 'Parents evening']],
      ['Parent', ['Science fair', 'Parents evening']],
      ['Student', ['Science fair']],
    ] as const) {
      const { db, svc, token } = await withFeed({ role: { role, roles: [role] } });
      day(db);
      expect(summaries(await svc.render(`${token}.ics`, NOW))).toEqual(expected);
    }
  });

  it('leaves staff-only blocks out of a parent or student feed, and keeps them for a teacher', async () => {
    const sk = (x: string) => `SCHOOL#${SCHOOL}#${x}`;
    const summaries = (ics: string | null) => ics!.split('\r\n').filter((l) => l.startsWith('SUMMARY:')).map((l) => l.slice(8));
    for (const [role, expected] of [
      ['Teacher', ['Winter break', 'Teacher training']],
      ['Parent', ['Winter break']],
      ['Student', ['Winter break']],
    ] as const) {
      const { db, svc, token } = await withFeed({ role: { role, roles: [role] } });
      db.put({ tenantId: T, entityKey: sk('BLOCK#b1'), entityType: 'CALENDARBLOCK', blockId: 'b1', blockName: 'Winter break', blockDescriptor: 'school_vacation', childEventType: 'holiday', startDate: '2026-12-25', endDate: '2027-01-05' });
      db.put({ tenantId: T, entityKey: sk('BLOCK#b2'), entityType: 'CALENDARBLOCK', blockId: 'b2', blockName: 'Teacher training', blockDescriptor: 'other', childEventType: 'in_service', startDate: '2027-01-06', endDate: '2027-01-07' });
      expect(summaries(await svc.render(`${token}.ics`, NOW))).toEqual(expected);
    }
  });
});
