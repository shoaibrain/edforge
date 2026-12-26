import { ConflictException } from '@nestjs/common';
import { coverOfferActionSchema, createCoverOfferSchema, type TimetablePeriodDto } from '@aibrains/shared-types';
import { AcademicAuditService } from '../common/services/academic-audit.service';
import type { RequestContext } from '../common/entities';
import { CoverOffersService } from './cover-offers.service';
import { CoverKeys, encodeOfferId, readCoverLinks } from './cover-offer.entity';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHOOL = '22222222-2222-4222-8222-222222222222';
const SECTION = '66666666-6666-4666-8666-666666666666';
const OTHER = '77777777-7777-4777-8777-777777777777';
const T1 = 'a1111111-1111-4111-8111-111111111111';
const T2 = 'a2222222-2222-4222-8222-222222222222';
const T3 = 'a3333333-3333-4333-8333-333333333333';
const T4 = 'a4444444-4444-4444-8444-444444444444';
const TODAY = '2026-12-23';

/** In-memory main table: get, prefix query and all-or-nothing transactions with the conditions this service writes. */
class FakeTable {
  readonly rows = new Map<string, Record<string, any>>();
  /** When set, transactions wait until this many have arrived, so concurrent accepts all read the offer open first. */
  gate?: { count: number; waiting: Array<() => void> };

  getClient = jest.fn().mockResolvedValue({});
  getTableName = () => 'academics';
  getItem = jest.fn(async (_c: unknown, _t: string, key: string) => (this.rows.has(key) ? structuredClone(this.rows.get(key)) : null));
  query = jest.fn(async (_c: unknown, _t: string, prefix: string) => ({
    items: [...this.rows.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => structuredClone(v)),
    hasMore: false,
  }));

  async transactWrite(_c: unknown, items: any[]): Promise<void> {
    if (this.gate) {
      const gate = this.gate;
      await new Promise<void>((resolve) => {
        gate.waiting.push(resolve);
        if (gate.waiting.length >= gate.count) gate.waiting.forEach((r) => r());
      });
    }
    const reasons = items.map((item) => {
      const op = item.Put ?? item.Update;
      const key = item.Put ? op.Item.entityKey : op.Key.entityKey;
      return { Code: holds(op.ConditionExpression, this.rows.get(key), op.ExpressionAttributeNames ?? {}, op.ExpressionAttributeValues ?? {}) ? 'None' : 'ConditionalCheckFailed' };
    });
    if (reasons.some((r) => r.Code !== 'None')) {
      throw Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException', CancellationReasons: reasons });
    }
    for (const item of items) {
      if (item.Put) this.rows.set(item.Put.Item.entityKey, structuredClone(item.Put.Item));
      else this.rows.set(item.Update.Key.entityKey, applySet(this.rows.get(item.Update.Key.entityKey) ?? {}, item.Update));
    }
  }
}

function holds(condition: string | undefined, row: Record<string, any> | undefined, names: Record<string, string>, values: Record<string, any>): boolean {
  if (!condition) return true;
  if (/\s+OR\s+/.test(condition)) return condition.split(/\s+OR\s+/).some((c) => holds(c, row, names, values));
  return condition.split(/\s+AND\s+/).every((clause) => {
    if (clause === 'attribute_not_exists(entityKey)') return !row;
    const exists = /^attribute_exists\((\w+)\)$/.exec(clause);
    if (exists) return row?.[exists[1]] !== undefined;
    const contains = /^contains\((\w+), (:\w+)\)$/.exec(clause);
    if (contains) return Array.isArray(row?.[contains[1]]) && row![contains[1]].includes(values[contains[2]]);
    const [lhs, rhs] = clause.split(/\s*=\s*/);
    return !!row && row[names[lhs] ?? lhs] === values[rhs];
  });
}

function applySet(row: Record<string, any>, u: { UpdateExpression: string; ExpressionAttributeNames?: Record<string, string>; ExpressionAttributeValues: Record<string, any> }) {
  const out = structuredClone(row);
  const names = u.ExpressionAttributeNames ?? {};
  for (const part of u.UpdateExpression.replace(/^SET\s+/, '').split(/,\s*/)) {
    const [lhs, rhs] = part.split(/\s*=\s*/);
    const field = names[lhs] ?? lhs;
    const inc = /\+\s*(:\w+)$/.exec(rhs);
    out[field] = inc ? (out[field] ?? 0) + u.ExpressionAttributeValues[inc[1]] : u.ExpressionAttributeValues[rhs];
  }
  return out;
}

const ctx = (userId: string, role = 'User'): RequestContext => ({ tenantId: TENANT, userId, role, jwtToken: 't', email: '' } as RequestContext);

function period(over: Partial<TimetablePeriodDto> = {}): TimetablePeriodDto {
  return {
    order: 1, classPeriodId: 'p1', periodName: 'First', startTime: '09:00', endTime: '09:45', sectionId: SECTION, sectionName: '7B Science',
    courseName: 'Science', room: null, staff: [{ staffId: T1, role: 'primary' }], cover: null, coverNeeded: { absentStaffId: T1 }, attendanceTaken: null,
    ...over,
  };
}

function setup(opts: { periods?: TimetablePeriodDto[]; leaders?: string[]; staffOf?: Record<string, string>; leaveFails?: boolean; attendance?: Array<{ staffId: string; status: string }> | null } = {}) {
  const table = new FakeTable();
  const leaders = new Set(opts.leaders ?? ['vp']);
  const staffOf = opts.staffOf ?? { t2: T2, t3: T3, t4: T4 };
  const identityClient = {
    getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
    checkPermission: jest.fn(async (userId: string) => ({ allowed: leaders.has(userId) })),
    getOwnStaffId: jest.fn(async (userId: string) => ({ staffId: staffOf[userId], failed: false })),
    listApprovedLeave: jest.fn(async () => {
      if (opts.leaveFails) throw new Error('down');
      return { rows: [{ staffId: T1, startDate: TODAY, endDate: TODAY }], truncated: false };
    }),
    getStaffAttendanceDay: jest.fn().mockResolvedValue({
      enabled: true,
      entries: opts.attendance === undefined ? [{ staffId: T2, status: 'present' }, { staffId: T3, status: 'late' }, { staffId: T4, status: 'present' }] : opts.attendance,
    }),
    getSchoolStaff: jest.fn().mockResolvedValue({
      items: [
        { staffId: T1, firstName: 'Asha', lastSurname: 'K', role: 'teacher', employmentStatus: 'active' },
        { staffId: T2, firstName: 'Bina', lastSurname: 'L', role: 'teacher', employmentStatus: 'active' },
        { staffId: T3, firstName: 'Chandra', lastSurname: 'M', role: 'substitute', employmentStatus: 'active' },
        { staffId: T4, firstName: 'Dipak', lastSurname: 'N', role: 'accountant', employmentStatus: 'active' },
      ],
      hasMore: false,
    }),
  };
  const dataScope = { invalidateScope: jest.fn() };
  const timetable = { timetable: jest.fn().mockResolvedValue({ periods: opts.periods ?? [period()] }) };
  const audit = new AcademicAuditService(table as never);
  const messages = { send: jest.fn().mockResolvedValue({ status: 'queued', sendId: 's1', recipients: 1 }) };
  const service = new CoverOffersService(table as never, identityClient as never, dataScope as never, timetable as never, audit, messages as never);
  return { service, table, identityClient, dataScope, timetable, messages };
}

const offerId = encodeOfferId(TODAY, SECTION, 'p1');
const offerBody = { schoolId: SCHOOL, sectionId: SECTION, classPeriodId: 'p1', staffIds: [T2, T3] };
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e?.response?.code ?? e?.message);

describe('CoverOffersService (#2392)', () => {
  beforeEach(() => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: { acadCoverOffers: 'on' } });
    jest.useFakeTimers({ now: new Date('2026-12-23T04:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
    jest.useRealTimers();
  });

  it('is 404 COVER_OFFERS_DISABLED while the switch is off, and reads nothing', async () => {
    process.env.CORE_FLAGS_JSON = JSON.stringify({ academics: {} });
    const { service, table, identityClient } = setup();
    await expect(code(service.list({ schoolId: SCHOOL }, ctx('vp')))).resolves.toBe('COVER_OFFERS_DISABLED');
    await expect(code(service.create(offerBody, ctx('vp')))).resolves.toBe('COVER_OFFERS_DISABLED');
    await expect(code(service.act(SCHOOL, offerId, 'accept', ctx('t2')))).resolves.toBe('COVER_OFFERS_DISABLED');
    expect(table.getItem).not.toHaveBeenCalled();
    expect(identityClient.listApprovedLeave).not.toHaveBeenCalled();
  });

  describe('who is free', () => {
    it('lists the signed-in teachers and substitutes not teaching and not on leave', async () => {
      const busy = period({ sectionId: OTHER, sectionName: '8A', staff: [{ staffId: T2, role: 'primary' }], coverNeeded: null, classPeriodId: 'p9' });
      const { service, identityClient } = setup({ periods: [period(), busy] });
      const out = await service.list({ schoolId: SCHOOL, view: 'free', sectionId: SECTION, classPeriodId: 'p1' }, ctx('vp'));
      expect(out).toEqual({
        schoolId: SCHOOL,
        date: TODAY,
        period: { sectionId: SECTION, sectionName: '7B Science', classPeriodId: 'p1', periodName: 'First', startTime: '09:00', endTime: '09:45' },
        signIn: 'read',
        // T1 is on leave; T2 teaches an overlapping period; T4 is not a teacher.
        free: [{ staffId: T3, name: 'Chandra M', attendance: 'late', periodsToday: 0 }],
      });
      expect(identityClient.listApprovedLeave).toHaveBeenCalledWith(SCHOOL, { from: TODAY, to: TODAY }, expect.anything());
      expect(identityClient.getStaffAttendanceDay).toHaveBeenCalledWith(SCHOOL, TODAY, expect.anything());
    });

    it('is for leaders only', async () => {
      await expect(code(setup().service.list({ schoolId: SCHOOL, view: 'free', sectionId: SECTION, classPeriodId: 'p1' }, ctx('t2')))).resolves.toBe('COVER_LEADERS_ONLY');
    });

    it('is 503 when leave cannot be read, rather than offering the class to someone on leave', async () => {
      await expect(code(setup({ leaveFails: true }).service.list({ schoolId: SCHOOL, view: 'free', sectionId: SECTION, classPeriodId: 'p1' }, ctx('vp'))))
        .resolves.toBe('COVER_SOURCES_UNAVAILABLE');
    });

    it('is 404 when the classroom does not meet in that period that day', async () => {
      await expect(code(setup().service.list({ schoolId: SCHOOL, view: 'free', sectionId: SECTION, classPeriodId: 'p7' }, ctx('vp')))).resolves.toBe('COVER_PERIOD_NOT_FOUND');
    });
  });

  describe('offer', () => {
    it('writes one open offer for today, audited, naming the absent teacher of record', async () => {
      const { service, table } = setup({ attendance: null });
      const out = await service.create(offerBody, ctx('vp'));
      expect(out).toMatchObject({
        offerId, date: TODAY, status: 'open', absentStaffId: T1, substitute: null, version: 1,
        offeredTo: [{ staffId: T2, name: 'Bina L' }, { staffId: T3, name: 'Chandra M' }],
      });
      expect(table.rows.get(CoverKeys.offer(SCHOOL, TODAY, SECTION, 'p1'))).toMatchObject({ entityType: 'COVER_OFFER', offeredToIds: [T2, T3] });
      expect([...table.rows.values()].filter((r) => r.action === 'COVER_OFFERED')).toHaveLength(1);
    });

    it('refuses a teacher who is not free, another day, a second offer of the period and a period already covered', async () => {
      await expect(code(setup().service.create({ ...offerBody, staffIds: [T2, T4] }, ctx('vp')))).resolves.toBe('COVER_STAFF_NOT_FREE');
      await expect(code(setup().service.create({ ...offerBody, date: '2026-12-24' }, ctx('vp')))).resolves.toBe('COVER_DATE_NOT_TODAY');
      const { service } = setup();
      await service.create(offerBody, ctx('vp'));
      await expect(code(service.create(offerBody, ctx('vp')))).resolves.toBe('COVER_OFFER_EXISTS');
      const covered = setup({ periods: [period({ cover: { substituteStaffId: T3, absentStaffId: T1 }, coverNeeded: null })] });
      await expect(code(covered.service.create(offerBody, ctx('vp')))).resolves.toBe('COVER_ALREADY_COVERED');
    });

    it('refuses a caller without scheduling:edit', async () => {
      await expect(code(setup().service.create(offerBody, ctx('t2')))).resolves.toBe('COVER_LEADERS_ONLY');
    });
  });

  describe('accept', () => {
    it('makes the first teacher to accept the substitute: a dated link for that day, the classroom untouched', async () => {
      const { service, table, dataScope } = setup();
      await service.create(offerBody, ctx('vp'));
      const out = await service.act(SCHOOL, offerId, 'accept', ctx('t3'));
      expect(out).toMatchObject({ status: 'taken', substitute: { staffId: T3, name: 'Chandra M' }, version: 2 });
      expect(table.rows.get(CoverKeys.link(SCHOOL, TODAY, T3, 'p1'))).toMatchObject({
        entityType: 'COVER_LINK', date: TODAY, staffId: T3, sectionId: SECTION, classPeriodId: 'p1', absentStaffId: T1, offerId,
      });
      expect([...table.rows.keys()].some((k) => k.startsWith('SECTION#'))).toBe(false);
      expect(await readCoverLinks(table as never, {} as never, TENANT, SCHOOL, TODAY, T3)).toHaveLength(1);
      expect(dataScope.invalidateScope).toHaveBeenCalledWith('t3', SCHOOL);
      // The others now see it taken.
      await expect(code(service.act(SCHOOL, offerId, 'accept', ctx('t2')))).resolves.toBe('COVER_OFFER_TAKEN');
      const listed = await service.list({ schoolId: SCHOOL }, ctx('t2'));
      expect(listed).toMatchObject({ items: [{ offerId, status: 'taken', substitute: { staffId: T3 } }] });
    });

    it('race: two teachers accept at once; exactly one wins and the other gets COVER_OFFER_TAKEN', async () => {
      const { service, table } = setup();
      await service.create(offerBody, ctx('vp'));
      table.gate = { count: 2, waiting: [] };
      const results = await Promise.all([
        code(service.act(SCHOOL, offerId, 'accept', ctx('t2'))),
        code(service.act(SCHOOL, offerId, 'accept', ctx('t3'))),
      ]);
      expect(results.sort()).toEqual(['COVER_OFFER_TAKEN', 'ok']);
      const links = [...table.rows.values()].filter((r) => r.entityType === 'COVER_LINK');
      expect(links).toHaveLength(1);
      const offer = table.rows.get(CoverKeys.offer(SCHOOL, TODAY, SECTION, 'p1'))!;
      expect(offer).toMatchObject({ status: 'taken', substituteStaffId: links[0].staffId, version: 2 });
      expect([...table.rows.values()].filter((r) => r.action === 'COVER_ACCEPTED')).toHaveLength(1);
    });

    it('is 404 for a teacher the offer was not made to, and refuses a teacher already covering that period', async () => {
      const { service, table } = setup();
      await service.create({ ...offerBody, staffIds: [T2] }, ctx('vp'));
      await expect(code(service.act(SCHOOL, offerId, 'accept', ctx('t3')))).resolves.toBe('COVER_OFFER_NOT_FOUND');
      table.rows.set(CoverKeys.link(SCHOOL, TODAY, T2, 'p1'), { entityType: 'COVER_LINK', staffId: T2, sectionId: OTHER, classPeriodId: 'p1' });
      await expect(code(service.act(SCHOOL, offerId, 'accept', ctx('t2')))).resolves.toBe('COVER_STAFF_BUSY');
      expect(table.rows.get(CoverKeys.offer(SCHOOL, TODAY, SECTION, 'p1'))).toMatchObject({ status: 'open' });
    });

    it('refuses an offer for an earlier day', async () => {
      const { service, table } = setup();
      await service.create(offerBody, ctx('vp'));
      jest.setSystemTime(new Date('2026-12-24T04:00:00Z'));
      await expect(code(service.act(SCHOOL, offerId, 'accept', ctx('t2')))).resolves.toBe('COVER_OFFER_EXPIRED');
      expect([...table.rows.values()].some((r) => r.entityType === 'COVER_LINK')).toBe(false);
    });
  });

  describe('withdraw', () => {
    it('lets the offerer withdraw before acceptance; an accept then gets COVER_OFFER_WITHDRAWN; it can be offered again', async () => {
      const { service } = setup();
      await service.create(offerBody, ctx('vp'));
      await expect(service.act(SCHOOL, offerId, 'withdraw', ctx('vp'))).resolves.toMatchObject({ status: 'withdrawn', version: 2 });
      await expect(code(service.act(SCHOOL, offerId, 'accept', ctx('t2')))).resolves.toBe('COVER_OFFER_WITHDRAWN');
      await expect(service.create({ ...offerBody, staffIds: [T3] }, ctx('vp'))).resolves.toMatchObject({ status: 'open', version: 3, offeredTo: [{ staffId: T3 }] });
    });

    it('is refused once taken, and for a teacher', async () => {
      const { service } = setup();
      await service.create(offerBody, ctx('vp'));
      await expect(code(service.act(SCHOOL, offerId, 'withdraw', ctx('t2')))).resolves.toBe('COVER_LEADERS_ONLY');
      await service.act(SCHOOL, offerId, 'accept', ctx('t2'));
      const err = await service.act(SCHOOL, offerId, 'withdraw', ctx('vp')).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toMatchObject({ code: 'COVER_OFFER_TAKEN' });
    });
  });

  describe('release (#2581): cancelling an accepted cover', () => {
    /** 09:15 in Kathmandu: the period runs 09:00 to 09:45. */
    const DURING = new Date('2026-12-23T03:30:00Z');

    async function taken(opts: Parameters<typeof setup>[0] = { leaders: ['vp', 'principal'] }) {
      jest.setSystemTime(DURING);
      const env = setup(opts);
      await env.service.create(offerBody, ctx('vp'));
      await env.service.act(SCHOOL, offerId, 'accept', ctx('t2'));
      env.dataScope.invalidateScope.mockClear();
      return env;
    }
    const release = (env: { service: CoverOffersService }, who: RequestContext = ctx('vp'), version?: number) =>
      env.service.act(SCHOOL, offerId, 'release', who, version);

    it('takes the class back from the substitute and keeps who had it', async () => {
      const env = await taken();
      const out = await release(env, ctx('vp'), 2);
      expect(out).toMatchObject({
        status: 'withdrawn', substitute: null, version: 3, substituteNotified: true,
        released: { staffId: T2, name: 'Bina L', releasedAt: DURING.toISOString() },
      });
      await expect(readCoverLinks(env.table as never, {} as never, TENANT, SCHOOL, TODAY)).resolves.toEqual([]);
      expect(env.table.rows.get(CoverKeys.link(SCHOOL, TODAY, T2, 'p1'))).toMatchObject({ releasedAt: DURING.toISOString() });
      expect(env.dataScope.invalidateScope).toHaveBeenCalledWith('t2', SCHOOL);
      const events = [...env.table.rows.values()].filter((r) => r.action === 'COVER_RELEASED');
      expect(events).toHaveLength(1);
      expect(JSON.stringify(events[0])).toContain(T2);
      expect(JSON.stringify(events[0])).toContain('"vp"');
    });

    it('tells the substitute in the app', async () => {
      const env = await taken();
      await release(env);
      expect(env.messages.send).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT }), expect.objectContaining({
        schoolId: SCHOOL, source: 'cover.released', recipients: [`staff:${T2}`], channels: ['in_app', 'push'],
      }));
    });

    it('still cancels when the message cannot be sent, and says the substitute was not told', async () => {
      for (const send of [jest.fn().mockRejectedValue(new Error('down')), jest.fn().mockResolvedValue({ status: 'disabled' })]) {
        const env = await taken();
        env.messages.send.mockImplementation(send);
        await expect(release(env)).resolves.toMatchObject({ status: 'withdrawn', substituteNotified: false });
      }
    });

    it('lets the class be offered again, and the same teacher take it again', async () => {
      const env = await taken();
      await release(env);
      await expect(env.service.create(offerBody, ctx('vp'))).resolves.toMatchObject({ status: 'open', version: 4, released: null });
      await expect(env.service.act(SCHOOL, offerId, 'accept', ctx('t2'))).resolves.toMatchObject({ status: 'taken' });
      await expect(readCoverLinks(env.table as never, {} as never, TENANT, SCHOOL, TODAY, T2)).resolves.toHaveLength(1);
    });

    it('is open to the tenant admin and to the leader who arranged it, nobody else', async () => {
      await expect(release(await taken(), ctx('someone', 'TenantAdmin'))).resolves.toMatchObject({ status: 'withdrawn' });
      // Another leader, the substitute, and another teacher.
      for (const who of ['principal', 't2', 't3']) {
        const env = await taken();
        await expect(code(release(env, ctx(who)))).resolves.toBe('COVER_RELEASE_NOT_ARRANGER');
        await expect(readCoverLinks(env.table as never, {} as never, TENANT, SCHOOL, TODAY)).resolves.toHaveLength(1);
        expect(env.messages.send).not.toHaveBeenCalled();
      }
    });

    it('is refused to the arranger once they no longer lead the school', async () => {
      const env = await taken();
      env.identityClient.checkPermission.mockResolvedValue({ allowed: false });
      await expect(code(release(env))).resolves.toBe('COVER_RELEASE_NOT_ARRANGER');
    });

    it('is refused once the period has ended, or on a later day, also for the admin', async () => {
      for (const at of ['2026-12-23T04:00:00Z', '2026-12-24T03:30:00Z']) {
        const env = await taken();
        jest.setSystemTime(new Date(at));
        await expect(code(release(env, ctx('a', 'TenantAdmin')))).resolves.toBe('COVER_PERIOD_ENDED');
        expect(env.table.rows.get(CoverKeys.offer(SCHOOL, TODAY, SECTION, 'p1'))).toMatchObject({ status: 'taken' });
      }
    });

    it('is refused for an offer nobody has accepted, one already cancelled, and a stale version', async () => {
      jest.setSystemTime(DURING);
      const open = setup();
      await open.service.create(offerBody, ctx('vp'));
      await expect(code(release(open))).resolves.toBe('COVER_OFFER_NOT_TAKEN');
      await expect(code(release(await taken(), ctx('vp'), 1))).resolves.toBe('COVER_OFFER_CHANGED');
      const env = await taken();
      await release(env);
      await expect(code(release(env))).resolves.toBe('COVER_OFFER_WITHDRAWN');
    });
  });

  describe('list', () => {
    it('shows a leader every offer of the day and a teacher only the offers made to them', async () => {
      const { service } = setup({ staffOf: { t2: T2, t3: T3, t4: T4 } });
      await service.create({ ...offerBody, staffIds: [T2] }, ctx('vp'));
      await expect(service.list({ schoolId: SCHOOL }, ctx('vp'))).resolves.toMatchObject({ date: TODAY, items: [{ offerId }] });
      await expect(service.list({ schoolId: SCHOOL }, ctx('t2'))).resolves.toMatchObject({ items: [{ offerId }] });
      await expect(service.list({ schoolId: SCHOOL }, ctx('t3'))).resolves.toMatchObject({ items: [] });
    });

    it('rejects a malformed offer id', async () => {
      await expect(code(setup().service.act(SCHOOL, 'not-an-offer', 'accept', ctx('t2')))).resolves.toBe('INVALID_COVER_OFFER_ID');
    });
  });
});

describe('CoverOffersService assign and ask again (acadCoverAssign)', () => {
  const flags = (academics: Record<string, string>) => { process.env.CORE_FLAGS_JSON = JSON.stringify({ academics }); };
  beforeEach(() => {
    flags({ acadCoverOffers: 'on', acadCoverAssign: 'on' });
    jest.useFakeTimers({ now: new Date('2026-12-23T03:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    delete process.env.CORE_FLAGS_JSON;
    jest.useRealTimers();
  });

  const give = { ...offerBody, staffIds: [T2], assign: T2 };
  const free = { schoolId: SCHOOL, view: 'free' as const, sectionId: SECTION, classPeriodId: 'p1' };
  const linksOf = (table: FakeTable) => readCoverLinks(table as never, {} as never, TENANT, SCHOOL, TODAY);
  const sources = (messages: { send: jest.Mock }) => messages.send.mock.calls.map((c) => c[1].source);

  it('with the switch off, assign and ask again are 404 and asking tells nobody', async () => {
    flags({ acadCoverOffers: 'on' });
    const { service, table, messages } = setup();
    await expect(code(service.create(give, ctx('vp')))).resolves.toBe('COVER_ASSIGN_DISABLED');
    expect(table.rows.size).toBe(0);
    const asked = await service.create(offerBody, ctx('vp'));
    expect(asked).not.toHaveProperty('teachersNotified');
    await expect(code(service.act(SCHOOL, offerId, 'remind', ctx('vp')))).resolves.toBe('COVER_ASSIGN_DISABLED');
    await expect(code(service.act(SCHOOL, offerId, 'assign', ctx('vp'), undefined, T2))).resolves.toBe('COVER_ASSIGN_DISABLED');
    expect(messages.send).not.toHaveBeenCalled();
    const view: any = await service.list(free, ctx('vp'));
    expect(view.period).not.toHaveProperty('teacher');
    expect(view.free[0]).not.toHaveProperty('freeUntil');
  });

  it('tells each teacher asked', async () => {
    const { service, messages } = setup();
    await expect(service.create(offerBody, ctx('vp'))).resolves.toMatchObject({ status: 'open', teachersNotified: true });
    expect(messages.send).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      source: 'cover.asked', recipients: [`staff:${T2}`, `staff:${T3}`], pushTitle: 'Cover request',
    }));
  });

  it('assigns at once: offer taken, dated link, audited, the teacher told; it can be cancelled', async () => {
    const { service, table, messages } = setup();
    const out = await service.create(give, ctx('vp'));
    expect(out).toMatchObject({ status: 'taken', substitute: { staffId: T2, name: 'Bina L' }, substituteNotified: true, version: 1 });
    await expect(linksOf(table)).resolves.toMatchObject([{ staffId: T2, sectionId: SECTION }]);
    expect([...table.rows.values()].filter((r) => r.action === 'COVER_ASSIGNED')).toHaveLength(1);
    expect(sources(messages)).toEqual(['cover.assigned']);
    await expect(service.act(SCHOOL, offerId, 'release', ctx('vp'), out.version)).resolves.toMatchObject({ released: { staffId: T2 } });
    await expect(linksOf(table)).resolves.toEqual([]);
  });

  it('says the substitute was not told when the message is off, and keeps the assignment', async () => {
    const { service, table, messages } = setup();
    messages.send.mockResolvedValue({ status: 'disabled' });
    await expect(service.create(give, ctx('vp'))).resolves.toMatchObject({ status: 'taken', substituteNotified: false });
    await expect(linksOf(table)).resolves.toHaveLength(1);
  });

  it('refuses a teacher who is not free, and one already covering that period', async () => {
    await expect(code(setup().service.create({ ...offerBody, staffIds: [T4], assign: T4 }, ctx('vp')))).resolves.toBe('COVER_STAFF_NOT_FREE');
    const { service, table } = setup();
    table.rows.set(CoverKeys.link(SCHOOL, TODAY, T2, 'p1'), { entityType: 'COVER_LINK', staffId: T2, sectionId: OTHER, classPeriodId: 'p1' });
    await expect(code(service.create(give, ctx('vp')))).resolves.toBe('COVER_STAFF_BUSY');
    expect(table.rows.has(CoverKeys.offer(SCHOOL, TODAY, SECTION, 'p1'))).toBe(false);
  });

  it('assigns over an open ask, also to someone not asked; those asked see it taken', async () => {
    const { service, table } = setup();
    const asked = await service.create({ ...offerBody, staffIds: [T3] }, ctx('vp'));
    jest.setSystemTime(new Date('2026-12-23T03:05:00Z'));
    const out = await service.act(SCHOOL, offerId, 'assign', ctx('vp'), undefined, T2);
    expect(out).toMatchObject({ status: 'taken', substitute: { staffId: T2 }, offeredAt: asked.offeredAt, version: 2, offeredTo: [{ staffId: T3 }, { staffId: T2 }] });
    await expect(linksOf(table)).resolves.toMatchObject([{ staffId: T2 }]);
    await expect(code(service.act(SCHOOL, offerId, 'accept', ctx('t3')))).resolves.toBe('COVER_OFFER_TAKEN');
  });

  it('refuses assign on a stale version, on a taken offer, on a withdrawn one, and from a teacher', async () => {
    const { service } = setup();
    await service.create(offerBody, ctx('vp'));
    const assign = (who: string, version?: number) => code(service.act(SCHOOL, offerId, 'assign', ctx(who), version, T2));
    await expect(assign('t2')).resolves.toBe('COVER_LEADERS_ONLY');
    await expect(assign('vp', 9)).resolves.toBe('COVER_OFFER_CHANGED');
    await expect(assign('vp', 1)).resolves.toBe('ok');
    await expect(assign('vp')).resolves.toBe('COVER_OFFER_TAKEN');
    const other = setup().service;
    await other.create(offerBody, ctx('vp'));
    await other.act(SCHOOL, offerId, 'withdraw', ctx('vp'));
    await expect(code(other.act(SCHOOL, offerId, 'assign', ctx('vp'), undefined, T2))).resolves.toBe('COVER_OFFER_WITHDRAWN');
  });

  it('asks again once in ten minutes, leaving the version alone', async () => {
    const { service, messages } = setup();
    await service.create(offerBody, ctx('vp'));
    const remind = () => service.act(SCHOOL, offerId, 'remind', ctx('vp'));
    await expect(remind()).resolves.toMatchObject({ status: 'open', teachersNotified: true, remindedAt: '2026-12-23T03:00:00.000Z', version: 1 });
    await expect(code(remind())).resolves.toBe('COVER_REMIND_TOO_SOON');
    jest.setSystemTime(new Date('2026-12-23T03:11:00Z'));
    await expect(remind()).resolves.toMatchObject({ remindedAt: '2026-12-23T03:11:00.000Z' });
    expect(sources(messages)).toEqual(['cover.asked', 'cover.reminded', 'cover.reminded']);
    const keys = messages.send.mock.calls.slice(1).map((c) => c[1].dedupeKey);
    expect(new Set(keys).size).toBe(2);
    await expect(service.list({ schoolId: SCHOOL }, ctx('vp'))).resolves.toMatchObject({ items: [{ remindedAt: '2026-12-23T03:11:00.000Z' }] });
  });

  it('does not count a reminder that was not sent', async () => {
    const { service, messages } = setup();
    await service.create(offerBody, ctx('vp'));
    messages.send.mockResolvedValueOnce({ status: 'disabled' });
    await expect(service.act(SCHOOL, offerId, 'remind', ctx('vp'))).resolves.toMatchObject({ teachersNotified: false });
    await expect(service.act(SCHOOL, offerId, 'remind', ctx('vp'))).resolves.toMatchObject({ teachersNotified: true });
  });

  it('refuses asking again from a teacher and once taken', async () => {
    const { service } = setup();
    await service.create(offerBody, ctx('vp'));
    await expect(code(service.act(SCHOOL, offerId, 'remind', ctx('t2')))).resolves.toBe('COVER_LEADERS_ONLY');
    await service.act(SCHOOL, offerId, 'accept', ctx('t2'));
    await expect(code(service.act(SCHOOL, offerId, 'remind', ctx('vp')))).resolves.toBe('COVER_OFFER_TAKEN');
  });

  it('the free view names the class teacher, their sign-in, the last attendance and how long each is free', async () => {
    const first = period({ order: 0, classPeriodId: 'p0', periodName: 'Homeroom', startTime: '08:30', endTime: '09:00', attendanceTaken: true, coverNeeded: null });
    const later = period({ sectionId: OTHER, sectionName: '8A', classPeriodId: 'p3', startTime: '11:00', endTime: '11:45', staff: [{ staffId: T3, role: 'primary' }], coverNeeded: null });
    const { service } = setup({ periods: [first, period(), later] });
    const view: any = await service.list(free, ctx('vp'));
    expect(view.period).toMatchObject({ teacher: { staffId: T1, name: 'Asha K' }, teacherSignedIn: false, attendanceTakenIn: 'Homeroom' });
    expect(view.free.map((f: any) => [f.staffId, f.freeUntil])).toEqual([[T2, '11:45'], [T3, '11:00']]);
  });
});

describe('cover offer bodies', () => {
  const body = { schoolId: SCHOOL, sectionId: SECTION, classPeriodId: 'p1', staffIds: [T2] };
  it('assign names the one teacher in staffIds', () => {
    expect(createCoverOfferSchema.safeParse({ ...body, assign: T2 }).success).toBe(true);
    expect(createCoverOfferSchema.safeParse({ ...body, assign: T3 }).success).toBe(false);
    expect(createCoverOfferSchema.safeParse({ ...body, staffIds: [T2, T3], assign: T2 }).success).toBe(false);
  });
  it('staffId goes with the assign action only', () => {
    expect(coverOfferActionSchema.safeParse({ action: 'assign', staffId: T2 }).success).toBe(true);
    expect(coverOfferActionSchema.safeParse({ action: 'assign' }).success).toBe(false);
    expect(coverOfferActionSchema.safeParse({ action: 'remind', staffId: T2 }).success).toBe(false);
  });
});
