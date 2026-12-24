import 'reflect-metadata';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { tenantFlagKey } from '@app/common-utils';
import { CalendarEventDetailService } from './calendar-event-detail.service';
import { CalendarEventKeys, changeStamp, eventKeysFor, type CalendarDayEventsDto, type CalendarRangeEventsDto } from './calendar-event-detail';
import { CalendarDateKeyBuilder, createCalendarDateEntity, type CalendarEvent } from '../common/entities/calendar-date.entity';
import { EntityKeyBuilder, type GlobalRole, type RequestContext } from '../common/entities/base.entity';

const TENANT = 'tenant-1';
const SCHOOL = 'school-1';
const DATE = '2026-12-23';

const ctx = (userId: string, globalRole: GlobalRole = 'User' as GlobalRole): RequestContext =>
  ({ tenantId: TENANT, userId, email: `${userId}@example.edu`, globalRole, jwtToken: 'jwt' });

const sports: CalendarEvent = { eventType: 'school_program', description: 'Sports day', isAllDay: false, startTime: '10:00', endTime: '13:00', audience: 'all' };
const holiday: CalendarEvent = { eventType: 'holiday', description: 'Winter break', isAllDay: true };

function dayRow(events: CalendarEvent[], date = DATE) {
  return createCalendarDateEntity(TENANT, SCHOOL, {
    date, academicYearId: 'ay-1', calendarEvents: events, isInstructionalDay: true, isHoliday: false,
    isWeekend: false, dayOfWeek: 'wednesday', createdAt: 't', createdBy: 'u', updatedAt: 't', updatedBy: 'u', version: 1,
  });
}

const staffRow = (staffId: string, userId?: string, primarySchoolId = SCHOOL, name?: [string, string]) =>
  ({ entityType: 'STAFF', staffId, primarySchoolId, schoolAssignments: [], ...(userId && { userId }), ...(name && { firstName: name[0], lastSurname: name[1] }) });

function setup(opts: { events?: CalendarEvent[]; roles?: Record<string, string[]>; rows?: any[]; staff?: any[] } = {}) {
  /** Staff ids whose row the batch read leaves unread; tests push to it after writing a detail. */
  const unreadStaff: string[] = [];
  const items = new Map<string, any>();
  const day = opts.events === undefined ? dayRow([sports, holiday]) : opts.events.length ? dayRow(opts.events) : null;
  if (day) items.set(CalendarDateKeyBuilder.calendarDate(SCHOOL, DATE), day);
  for (const [userId, roles] of Object.entries(opts.roles ?? { 'teacher-u': ['Teacher'], 'vp-u': ['VicePrincipal'], 'parent-u': ['Parent'] })) {
    items.set(EntityKeyBuilder.roleAssignment(userId, SCHOOL), { entityType: 'ROLE_ASSIGNMENT', role: roles[0], roles, isActive: true });
  }
  for (const r of opts.rows ?? []) items.set(r.entityKey, r);
  const staff = opts.staff ?? [staffRow('stf-1', 'teacher-u'), staffRow('stf-2', 'other-u'), staffRow('stf-3')];
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => items.get(key) ?? null),
    putItem: jest.fn(async (_c: unknown, item: any) => { items.set(item.entityKey, item); }),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({
      items: [...items.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v), hasMore: false,
    })),
    queryKeyRange: jest.fn(async (_c: unknown, _t: string, from: string, to: string) => ({
      items: [...items.entries()].filter(([k]) => k >= from && k <= to).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v),
    })),
    batchGetItemsReportingUnread: jest.fn(async (_c: unknown, keys: Array<{ tenantId: string; entityKey: string }>) => {
      const unread = keys.filter((k) => unreadStaff.some((id) => k.entityKey === `STAFF#${id}`));
      return {
        items: staff.filter((s) => keys.some((k) => k.entityKey === `STAFF#${s.staffId}`) && !unread.some((k) => k.entityKey === `STAFF#${s.staffId}`)),
        unread,
      };
    }),
  };
  const audit = { emit: jest.fn().mockResolvedValue(undefined) };
  const service = new CalendarEventDetailService(ddb as any, audit as any);
  return { service, ddb, audit, items, unreadStaff };
}

const staffDay = (service: CalendarEventDetailService, ...a: Parameters<CalendarEventDetailService['listDay']>) =>
  service.listDay(...a) as Promise<CalendarDayEventsDto>;
const staffRange = (service: CalendarEventDetailService, ...a: Parameters<CalendarEventDetailService['listRange']>) =>
  service.listRange(...a) as Promise<CalendarRangeEventsDto>;

const flagOn = () => { process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: { [tenantFlagKey('acadCalendarEventDetail', TENANT)]: 'on' } }); };
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

const [SPORTS_KEY] = eventKeysFor([sports, holiday]);

describe('event keys', () => {
  it('stay the same when the day is re-saved in another order, and rank repeats', () => {
    const a = eventKeysFor([sports, holiday]);
    const b = eventKeysFor([holiday, sports]);
    expect(b).toEqual([a[1], a[0]]);
    const twice = eventKeysFor([sports, sports]);
    expect(twice[0]).not.toEqual(twice[1]);
    expect(twice[0].endsWith('.0')).toBe(true);
  });

  it('change stamp moves with a time or a detail change', () => {
    const s = changeStamp(sports);
    expect(changeStamp({ ...sports, endTime: '14:00' })).not.toEqual(s);
    expect(changeStamp(sports, { location: 'Main ground' })).not.toEqual(s);
    expect(changeStamp(sports, { responsibleStaffIds: ['b', 'a'] })).toEqual(changeStamp(sports, { responsibleStaffIds: ['a', 'b'] }));
  });

  it('change stamp moves with a headcount-only change', () => {
    const base = { location: 'Main ground', responsibleStaffIds: ['a'], expectedHeadcount: 240 };
    expect(changeStamp(sports, { ...base, expectedHeadcount: 260 })).not.toEqual(changeStamp(sports, base));
    expect(changeStamp(sports, { ...base, expectedHeadcount: undefined })).not.toEqual(changeStamp(sports, base));
  });
});

describe('switch off', () => {
  it('answers 404 on every route before any read', async () => {
    const { service, ddb } = setup();
    await expect(service.listDay(SCHOOL, DATE, ctx('vp-u'))).rejects.toMatchObject({ response: { code: 'CALENDAR_EVENT_DETAIL_OFF' } });
    await expect(service.putDetail(SCHOOL, DATE, SPORTS_KEY, {}, ctx('vp-u'))).rejects.toThrow(NotFoundException);
    await expect(service.markSeen(SCHOOL, DATE, SPORTS_KEY, ctx('vp-u'))).rejects.toThrow(NotFoundException);
    expect(ddb.getClient).not.toHaveBeenCalled();
  });
});

describe('switch on', () => {
  beforeEach(flagOn);

  it('lists the day with times and no detail on an old row', async () => {
    const { service } = setup();
    const res = await staffDay(service, SCHOOL, DATE, ctx('teacher-u'));
    expect(res.items).toHaveLength(2);
    expect(res.items[0]).toMatchObject({ eventKey: SPORTS_KEY, startTime: '10:00', endTime: '13:00', seenByMe: false });
    expect(res.items[0]).not.toHaveProperty('location');
    expect(res.items[0]).not.toHaveProperty('unseenCount');
  });

  it('answers an empty list for a day with no row', async () => {
    const { service } = setup({ events: [] });
    expect(await staffDay(service, SCHOOL, DATE, ctx('teacher-u'))).toEqual({ schoolId: SCHOOL, date: DATE, items: [] });
  });

  describe('saving details: only an event the editor can see', () => {
    it('writes nothing for a caller who is not staff, even past the permission check', async () => {
      const { service, ddb, audit } = setup();
      await expect(service.putDetail(SCHOOL, DATE, SPORTS_KEY, { location: 'Hall' }, ctx('parent-u'))).rejects.toThrow(ForbiddenException);
      await expect(service.putDetail(SCHOOL, DATE, SPORTS_KEY, { location: 'Hall' }, ctx('stranger'))).rejects.toThrow(ForbiddenException);
      expect(ddb.putItem).not.toHaveBeenCalled();
      expect(audit.emit).not.toHaveBeenCalled();
    });

    it("can't reach another school's event: the key is read from the school in the path only", async () => {
      const { service, ddb, audit } = setup({ roles: { 'vp-u': ['VicePrincipal'] } });
      ddb.getItem.mockImplementation(async (_c: unknown, _t: string, key: string) =>
        key.startsWith('ROLE') || key.includes('school-2') ? { entityType: 'ROLE_ASSIGNMENT', role: 'VicePrincipal', roles: ['VicePrincipal'], isActive: true } : null);
      await expect(service.putDetail('school-2', DATE, SPORTS_KEY, { location: 'Hall' }, ctx('vp-u')))
        .rejects.toMatchObject({ response: { code: 'CALENDAR_EVENT_NOT_FOUND' } });
      expect(ddb.getItem).toHaveBeenCalledWith(expect.anything(), expect.anything(), CalendarDateKeyBuilder.calendarDate('school-2', DATE));
      expect(ddb.putItem).not.toHaveBeenCalled();
      expect(audit.emit).not.toHaveBeenCalled();
    });
  });

  it('refuses callers with no role at the school, and keeps writes and seen marks for staff', async () => {
    const { service } = setup();
    await expect(service.listDay(SCHOOL, DATE, ctx('stranger'))).rejects.toThrow(ForbiddenException);
    await expect(service.markSeen(SCHOOL, DATE, SPORTS_KEY, ctx('stranger'))).rejects.toThrow(ForbiddenException);
    await expect(service.markSeen(SCHOOL, DATE, SPORTS_KEY, ctx('parent-u'))).rejects.toThrow(ForbiddenException);
    await expect(service.putDetail(SCHOOL, DATE, SPORTS_KEY, { location: 'Hall' }, ctx('parent-u'))).rejects.toThrow(ForbiddenException);
  });

  it('refuses a caller whose only role row is inactive or has expired', async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const { service } = setup({
      rows: [
        { entityKey: EntityKeyBuilder.roleAssignment('teacher-u', SCHOOL), entityType: 'ROLE_ASSIGNMENT', role: 'Teacher', roles: ['Teacher'], isActive: false },
        { entityKey: EntityKeyBuilder.roleAssignment('vp-u', SCHOOL), entityType: 'ROLE_ASSIGNMENT', role: 'VicePrincipal', roles: ['VicePrincipal'], isActive: true, expiresAt: past },
      ],
    });
    for (const user of ['teacher-u', 'vp-u']) {
      await expect(service.listDay(SCHOOL, DATE, ctx(user))).rejects.toMatchObject({ response: { code: 'CALENDAR_EVENT_DETAIL_STAFF_ONLY' } });
      await expect(service.markSeen(SCHOOL, DATE, SPORTS_KEY, ctx(user))).rejects.toThrow(ForbiddenException);
    }
  });

  it('rejects a bad date', async () => {
    const { service } = setup();
    await expect(service.listDay(SCHOOL, '23-12-2026', ctx('vp-u'))).rejects.toThrow(BadRequestException);
  });

  it('writes a detail, then shows unseen staff to leaders and the staff concerned only', async () => {
    const { service, audit, items } = setup({ roles: { 'teacher-u': ['Teacher'], 'vp-u': ['VicePrincipal'], 'other-u': ['Teacher'], 'third-u': ['Accountant'] } });
    const put = await service.putDetail(SCHOOL, DATE, SPORTS_KEY, { location: 'Main ground', responsibleStaffIds: ['stf-1', 'stf-2', 'stf-3'], expectedHeadcount: 240 }, ctx('admin', 'TenantAdmin' as GlobalRole));
    expect(put).toMatchObject({ location: 'Main ground', expectedHeadcount: 240, unseenCount: 3 });
    expect(items.get(CalendarEventKeys.detail(SCHOOL, DATE, SPORTS_KEY))).toMatchObject({ version: 1, entityType: 'CALENDAREVENTDETAIL' });
    expect(audit.emit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ targetEntity: 'CALENDAR_DATE', action: 'create' }));

    const seen = await service.markSeen(SCHOOL, DATE, SPORTS_KEY, ctx('teacher-u'));
    expect(seen.changeStamp).toEqual(put.changeStamp);

    const teacher = (await staffDay(service, SCHOOL, DATE, ctx('teacher-u'))).items[0];
    expect(teacher).toMatchObject({ seenByMe: true, unseenCount: 2, unseenStaffIds: ['stf-2', 'stf-3'] });
    const vp = (await staffDay(service, SCHOOL, DATE, ctx('vp-u'))).items[0];
    expect(vp).toMatchObject({ seenByMe: false, unseenCount: 2 });
    const bystander = (await staffDay(service, SCHOOL, DATE, ctx('third-u'))).items[0];
    expect(bystander).toMatchObject({ location: 'Main ground' });
    expect(bystander).not.toHaveProperty('unseenCount');
  });

  it('staff whose record could not be read count as unknown, never as unseen', async () => {
    const { service, unreadStaff } = setup();
    await service.putDetail(SCHOOL, DATE, SPORTS_KEY, { responsibleStaffIds: ['stf-1', 'stf-2', 'stf-3'] }, ctx('vp-u'));
    await service.markSeen(SCHOOL, DATE, SPORTS_KEY, ctx('teacher-u'));
    unreadStaff.push('stf-2');
    const vp = (await staffDay(service, SCHOOL, DATE, ctx('vp-u'))).items[0];
    expect(vp).toMatchObject({ unseenCount: 1, unseenStaffIds: ['stf-3'], unknownCount: 1, unknownStaffIds: ['stf-2'] });
    unreadStaff.length = 0;
    const later = (await staffDay(service, SCHOOL, DATE, ctx('vp-u'))).items[0];
    expect(later).toMatchObject({ unseenCount: 2, unseenStaffIds: ['stf-2', 'stf-3'] });
    expect(later).not.toHaveProperty('unknownCount');
    expect(later).not.toHaveProperty('unknownStaffIds');
  });

  it('refuses to save responsible staff it could not read, rather than call them not found', async () => {
    const { service, unreadStaff } = setup();
    unreadStaff.push('stf-2');
    await expect(service.putDetail(SCHOOL, DATE, SPORTS_KEY, { responsibleStaffIds: ['stf-1', 'stf-2'] }, ctx('vp-u')))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: 'STAFF_READ_INCOMPLETE' }) });
  });

  it('a later change makes everyone unseen again', async () => {
    const { service } = setup();
    await service.putDetail(SCHOOL, DATE, SPORTS_KEY, { responsibleStaffIds: ['stf-1'] }, ctx('vp-u'));
    await service.markSeen(SCHOOL, DATE, SPORTS_KEY, ctx('teacher-u'));
    expect((await staffDay(service, SCHOOL, DATE, ctx('vp-u'))).items[0].unseenCount).toBe(0);
    const again = await service.putDetail(SCHOOL, DATE, SPORTS_KEY, { responsibleStaffIds: ['stf-1'], location: 'Hall' }, ctx('vp-u'));
    expect(again).toMatchObject({ unseenCount: 1, unseenStaffIds: ['stf-1'] });
  });

  it('a headcount-only change moves the change stamp and makes the event unseen', async () => {
    const { service } = setup();
    const first = await service.putDetail(SCHOOL, DATE, SPORTS_KEY, { location: 'Hall', responsibleStaffIds: ['stf-1'], expectedHeadcount: 240 }, ctx('vp-u'));
    await service.markSeen(SCHOOL, DATE, SPORTS_KEY, ctx('teacher-u'));
    expect((await staffDay(service, SCHOOL, DATE, ctx('teacher-u'))).items[0]).toMatchObject({ seenByMe: true, unseenCount: 0 });
    const again = await service.putDetail(SCHOOL, DATE, SPORTS_KEY, { location: 'Hall', responsibleStaffIds: ['stf-1'], expectedHeadcount: 260 }, ctx('vp-u'));
    expect(again.changeStamp).not.toEqual(first.changeStamp);
    expect((await staffDay(service, SCHOOL, DATE, ctx('teacher-u'))).items[0]).toMatchObject({ seenByMe: false, unseenCount: 1, unseenStaffIds: ['stf-1'] });
  });

  it('refuses an unknown event key and staff from another school', async () => {
    const { service, ddb } = setup({ staff: [staffRow('stf-1', 'teacher-u'), staffRow('stf-9', 'x', 'school-2')] });
    await expect(service.putDetail(SCHOOL, DATE, 'holiday.0000000000.0', {}, ctx('vp-u'))).rejects.toMatchObject({ response: { code: 'CALENDAR_EVENT_NOT_FOUND' } });
    await expect(service.putDetail(SCHOOL, DATE, SPORTS_KEY, { responsibleStaffIds: ['stf-1', 'stf-9'] }, ctx('vp-u')))
      .rejects.toMatchObject({ response: { code: 'STAFF_NOT_FOUND', meta: { staffIds: ['stf-9'] } } });
    expect(ddb.putItem).not.toHaveBeenCalled();
  });

  it('refuses an archived staff member as responsible', async () => {
    const { service, ddb } = setup({ staff: [staffRow('stf-1', 'teacher-u'), { ...staffRow('stf-4', 'gone-u'), archivedAt: '2026-11-01T00:00:00.000Z' }] });
    await expect(service.putDetail(SCHOOL, DATE, SPORTS_KEY, { responsibleStaffIds: ['stf-1', 'stf-4'] }, ctx('vp-u')))
      .rejects.toMatchObject({ status: 400, response: { code: 'STAFF_NOT_FOUND', meta: { staffIds: ['stf-4'] } } });
    expect(ddb.putItem).not.toHaveBeenCalled();
  });
});

describe('family answer: the place only', () => {
  beforeEach(flagOn);
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  const meeting: CalendarEvent = { eventType: 'conference_day', description: 'Family meeting', isAllDay: false, startTime: '15:00', audience: 'parents' };
  const planning: CalendarEvent = { eventType: 'school_program', description: 'Staff planning', isAllDay: false, startTime: '08:00', audience: 'faculty' };
  const parentsOnly: CalendarEvent = { eventType: 'school_program', description: 'Parents evening', isAllDay: false, startTime: '18:00', audience: 'parents' };
  const events = [sports, meeting, planning, parentsOnly, holiday];
  const keys = eventKeysFor(events);
  const detail = (i: number, location: string) => ({
    tenantId: TENANT, entityKey: CalendarEventKeys.detail(SCHOOL, DATE, keys[i]), entityType: 'CALENDAREVENTDETAIL',
    schoolId: SCHOOL, date: DATE, eventKey: keys[i], location, responsibleStaffIds: ['stf-1'], expectedHeadcount: 31,
  });
  const rows = [detail(0, 'Main ground'), detail(1, 'Room 12'), detail(2, 'Staff room'), detail(3, 'Hall')];
  const roles = { 'parent-u': ['Parent'], 'student-u': ['Student'], 'teacher-u': ['Teacher'] };

  it('gives a parent the place of the events they already see, and nothing about staff, headcount or seen', async () => {
    const { service } = setup({ events, rows, roles });
    const res = await service.listDay(SCHOOL, DATE, ctx('parent-u'));
    expect(res).toEqual({
      schoolId: SCHOOL, date: DATE, view: 'family',
      items: [
        { eventKey: keys[0], date: DATE, eventType: 'school_program', isAllDay: false, startTime: '10:00', endTime: '13:00', location: 'Main ground' },
        { eventKey: keys[3], date: DATE, eventType: 'school_program', isAllDay: false, startTime: '18:00', location: 'Hall' },
      ],
    });
    expect(JSON.stringify(res)).not.toMatch(/stf-1|31|seen|Staff room|description|Parents evening/);
  });

  it('never gives the place of a meeting, even when the family is shown the event', async () => {
    const { service } = setup({ events, rows, roles });
    for (const user of ['parent-u', 'student-u']) {
      const res = await service.listDay(SCHOOL, DATE, ctx(user));
      expect(res.items.map((i) => i.eventKey)).not.toContain(keys[1]);
      expect(JSON.stringify(res)).not.toContain('Room 12');
    }
  });

  it('gives nothing for an event not shared with that viewer: a student does not get a parents-only event', async () => {
    const { service } = setup({ events, rows, roles });
    const res = await service.listDay(SCHOOL, DATE, ctx('student-u'));
    expect(res.items.map((i) => i.eventKey)).toEqual([keys[0]]);
  });

  it('staff still get the full answer for the same day', async () => {
    const { service } = setup({ events, rows, roles });
    const res = await staffDay(service, SCHOOL, DATE, ctx('teacher-u'));
    expect(res).not.toHaveProperty('view');
    expect(res.items).toHaveLength(5);
    expect(res.items[2]).toMatchObject({ location: 'Staff room', responsibleStaffIds: ['stf-1'] });
  });
});

describe('responsible staff names', () => {
  beforeEach(flagOn);
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  it('names each responsible staff member, and leaves the name off one whose record could not be read', async () => {
    const { service, unreadStaff } = setup({
      staff: [staffRow('stf-1', 'teacher-u', SCHOOL, ['Monica', 'Jenkins']), staffRow('stf-2', 'other-u', SCHOOL, ['Ray', 'Ortiz'])],
    });
    await service.putDetail(SCHOOL, DATE, SPORTS_KEY, { responsibleStaffIds: ['stf-1', 'stf-2'], expectedHeadcount: 31 }, ctx('vp-u'));
    unreadStaff.push('stf-2');
    const item = (await staffDay(service, SCHOOL, DATE, ctx('vp-u'))).items[0];
    expect(item).toMatchObject({
      responsibleStaff: [{ staffId: 'stf-1', name: 'Monica Jenkins' }, { staffId: 'stf-2' }],
      unknownStaffIds: ['stf-2'],
    });
  });
});

describe('range read', () => {
  beforeEach(flagOn);
  afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

  const NEXT = '2026-12-24';
  const LATER = '2027-01-20';
  const fair: CalendarEvent = { eventType: 'school_program', description: 'Book fair', isAllDay: false, startTime: '09:00', audience: 'all' };
  const [FAIR_KEY] = eventKeysFor([fair]);
  const rows = (extra: any[] = []) => [
    dayRow([fair], NEXT), dayRow([fair], LATER),
    { tenantId: TENANT, entityKey: CalendarEventKeys.detail(SCHOOL, NEXT, FAIR_KEY), entityType: 'CALENDAREVENTDETAIL', schoolId: SCHOOL, date: NEXT, eventKey: FAIR_KEY, location: 'Library', responsibleStaffIds: ['stf-1'] },
    ...extra,
  ];

  it('lists every day of the range in date order, each item with its date, in two key-range reads', async () => {
    const { service, ddb } = setup({ rows: rows(), staff: [staffRow('stf-1', 'teacher-u', SCHOOL, ['Monica', 'Jenkins'])] });
    const res = await staffRange(service, SCHOOL, DATE, '2026-12-30', ctx('vp-u'));
    expect(res).toMatchObject({ schoolId: SCHOOL, from: DATE, to: '2026-12-30' });
    expect(res.items.map((i) => [i.date, i.eventKey])).toEqual([[DATE, SPORTS_KEY], [DATE, eventKeysFor([sports, holiday])[1]], [NEXT, FAIR_KEY]]);
    expect(res.items[2]).toMatchObject({ location: 'Library', responsibleStaff: [{ staffId: 'stf-1', name: 'Monica Jenkins' }] });
    expect(ddb.queryKeyRange).toHaveBeenCalledTimes(2);
    expect(ddb.getItem.mock.calls.filter(([, , k]: any[]) => String(k).includes('#DATE#'))).toHaveLength(0);
  });

  it('matches the day read item for item', async () => {
    const { service } = setup({ rows: rows() });
    const day = await staffDay(service, SCHOOL, NEXT, ctx('vp-u'));
    const range = await staffRange(service, SCHOOL, NEXT, NEXT, ctx('vp-u'));
    expect(range.items).toEqual(day.items.map((i) => ({ date: NEXT, ...i })));
  });

  it('takes up to 42 days and refuses longer, reversed or bad ranges with 400 CALENDAR_RANGE_INVALID', async () => {
    const { service } = setup({ rows: rows() });
    await expect(service.listRange(SCHOOL, '2026-12-01', '2027-01-11', ctx('vp-u'))).resolves.toBeDefined();
    for (const [from, to] of [['2026-12-01', '2027-01-12'], [NEXT, DATE], [DATE, ''], [DATE, '2026-13-01'], ['2026-02-01', '2026-02-30']]) {
      await expect(service.listRange(SCHOOL, from, to, ctx('vp-u'))).rejects.toMatchObject({ response: { code: 'CALENDAR_RANGE_INVALID' } });
    }
    await expect(service.listRange(SCHOOL, 'x', DATE, ctx('vp-u'))).rejects.toThrow(BadRequestException);
    await expect(service.listRange(SCHOOL, '2026-04-31', '2026-05-02', ctx('vp-u'))).rejects.toMatchObject({ response: { code: 'INVALID_DATE' } });
    await expect(service.listDay(SCHOOL, '2026-02-30', ctx('vp-u'))).rejects.toMatchObject({ response: { code: 'INVALID_DATE' } });
  });

  it('gives a family only the places, across the range', async () => {
    const { service } = setup({ rows: rows(), roles: { 'parent-u': ['Parent'] } });
    const res = await staffRange(service, SCHOOL, DATE, '2026-12-30', ctx('parent-u'));
    expect(res).toEqual({
      schoolId: SCHOOL, from: DATE, to: '2026-12-30', view: 'family',
      items: [{ eventKey: FAIR_KEY, date: NEXT, eventType: 'school_program', isAllDay: false, startTime: '09:00', location: 'Library' }],
    });
  });

  it('answers 404 while the switch is off, and refuses a caller with no role', async () => {
    const { service } = setup({ rows: rows() });
    await expect(service.listRange(SCHOOL, DATE, NEXT, ctx('stranger'))).rejects.toThrow(ForbiddenException);
    delete process.env.CORE_FLAGS_JSON;
    await expect(service.listRange(SCHOOL, DATE, NEXT, ctx('vp-u'))).rejects.toThrow(NotFoundException);
  });
});
