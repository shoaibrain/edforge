import 'reflect-metadata';
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { tenantFlagKey, type AcademicFlag } from '@app/common-utils';
import { CalendarEventDetailService } from './calendar-event-detail.service';
import { CalendarEventKeys, addCalendarEventSchema, eventKeysFor, type AddCalendarEventDto, type CalendarDayEventsDto } from './calendar-event-detail';
import { CalendarDateKeyBuilder, createCalendarDateEntity, type CalendarDate, type CalendarEvent } from '../common/entities/calendar-date.entity';
import { EntityKeyBuilder, type GlobalRole, type RequestContext } from '../common/entities/base.entity';
import { filterCalendarEventsForFamily, resolveFamilyViewerScope } from '../common/utils/calendar-audience';

const TENANT = 'tenant-1';
const SCHOOL = 'school-1';
const OTHER = 'school-2';
const DATE = '2027-02-11';

const ctx = (userId: string, globalRole: GlobalRole = 'User' as GlobalRole): RequestContext =>
  ({ tenantId: TENANT, userId, email: `${userId}@example.edu`, globalRole, jwtToken: 'jwt' });
const admin = ctx('admin', 'TenantAdmin' as GlobalRole);

const ROLES: Record<string, string[]> = {
  'principal-u': ['Principal'], 'vp-u': ['VicePrincipal'], 'staff-u': ['Staff'], 'acct-u': ['Accountant'],
  'teacher-u': ['Teacher'], 'nurse-u': ['Nurse'], 'counselor-u': ['Counselor'], 'crew-u': ['TransportCrew'],
  'parent-u': ['Parent'], 'student-u': ['Student'],
};

const fair: AddCalendarEventDto = {
  kind: 'school', title: 'Science fair judging', date: DATE, isAllDay: false, startTime: '12:30', endTime: '13:00',
  location: 'Gym', notes: 'Judges meet at the door', audience: 'whole_school',
};

/** A fake table that applies the two update shapes the service sends. */
function setup(opts: { events?: CalendarEvent[]; roles?: Record<string, string[]>; roleSchool?: string } = {}) {
  const items = new Map<string, any>();
  if (opts.events) {
    items.set(CalendarDateKeyBuilder.calendarDate(SCHOOL, DATE), createCalendarDateEntity(TENANT, SCHOOL, {
      date: DATE, academicYearId: 'ay-1', calendarEvents: opts.events, isInstructionalDay: true, isHoliday: false,
      isWeekend: false, dayOfWeek: 'thursday', createdAt: 't', createdBy: 'u', updatedAt: 't', updatedBy: 'u', version: 1,
    }));
  }
  for (const [userId, roles] of Object.entries(opts.roles ?? ROLES)) {
    items.set(EntityKeyBuilder.roleAssignment(userId, opts.roleSchool ?? SCHOOL), { entityType: 'ROLE_ASSIGNMENT', role: roles[0], roles, isActive: true });
  }
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (items.has(key) ? structuredClone(items.get(key)) : null)),
    putItem: jest.fn(async (_c: unknown, item: any) => { items.set(item.entityKey, item); }),
    deleteItem: jest.fn(async (_c: unknown, _t: string, key: string) => { items.delete(key); }),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({
      items: [...items.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v), hasMore: false,
    })),
    updateItem: jest.fn(async (_c: unknown, _t: string, key: string, expr: string, values: any, condition?: string) => {
      const row = items.get(key);
      const fail = () => Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });
      if (!row) throw fail();
      if (expr.startsWith('SET calendarEvents = list_append')) {
        if (condition?.includes('size(') && (row.calendarEvents?.length ?? 0) !== values[':size']) throw fail();
        row.calendarEvents = [...(row.calendarEvents ?? []), ...values[':added']];
      } else {
        const i = Number(/REMOVE calendarEvents\[(\d+)\]/.exec(expr)![1]);
        const ev = row.calendarEvents[i];
        const same = ev && ev.eventType === values[':t'] && (condition!.includes('attribute_not_exists') ? ev.description === undefined : ev.description === values[':d']);
        if (!same) throw fail();
        row.calendarEvents = row.calendarEvents.filter((_: unknown, j: number) => j !== i);
      }
      return structuredClone(row);
    }),
    batchGetItemsReportingUnread: jest.fn(async () => ({ items: [], unread: [] })),
  };
  const calendarDates = {
    ensureDayRow: jest.fn(async (schoolId: string, date: string) => {
      const key = CalendarDateKeyBuilder.calendarDate(schoolId, date);
      if (!items.has(key)) {
        items.set(key, createCalendarDateEntity(TENANT, schoolId, {
          date, academicYearId: 'ay-1', calendarEvents: [{ eventType: 'instructional_day', isAllDay: true }], isInstructionalDay: true,
          isHoliday: false, isWeekend: false, dayOfWeek: 'thursday', createdAt: 't', createdBy: 'SYSTEM', updatedAt: 't', updatedBy: 'SYSTEM', version: 1,
        }));
      }
      return structuredClone(items.get(key));
    }),
  };
  const audit = { emit: jest.fn().mockResolvedValue(undefined) };
  const service = new CalendarEventDetailService(ddb as any, audit as any, calendarDates as any);
  const day = () => items.get(CalendarDateKeyBuilder.calendarDate(SCHOOL, DATE)) as CalendarDate | undefined;
  return { service, ddb, audit, items, day, calendarDates };
}

const switches = (on: AcademicFlag[]) => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: Object.fromEntries(on.map((f) => [tenantFlagKey(f, TENANT), 'on'])) });
};
beforeEach(() => switches(['acadCalendarAddEvent', 'acadCalendarEventDetail']));
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

describe('add one event: the request shape', () => {
  const parse = (v: object) => addCalendarEventSchema.safeParse({ ...fair, ...v });
  it('takes the form as the design sends it', () => expect(parse({}).success).toBe(true));
  it('refuses a timed event without both times, an all-day event with times, and an end before the start', () => {
    expect(parse({ endTime: undefined }).success).toBe(false);
    expect(parse({ isAllDay: true }).success).toBe(false);
    expect(parse({ startTime: '13:00', endTime: '12:30' }).success).toBe(false);
    expect(parse({ startTime: '25:00' }).success).toBe(false);
  });
  it('keeps a staff meeting staff-only and a fee date for the whole school', () => {
    expect(parse({ kind: 'staff_meeting', audience: 'whole_school' }).success).toBe(false);
    expect(parse({ kind: 'staff_meeting', audience: 'staff' }).success).toBe(true);
    expect(parse({ kind: 'fees', audience: 'staff' }).success).toBe(false);
  });
  it('has no No school, exam, health or meeting-with-a-student kind, and no extra fields', () => {
    for (const kind of ['holiday', 'exam', 'health', 'meeting', 'academic']) expect(parse({ kind }).success).toBe(false);
    expect(parse({ studentId: 's-1' }).success).toBe(false);
    expect(parse({ sectionId: 'sec-1' }).success).toBe(false);
  });
});

describe('add one event: who may add what', () => {
  it('is 404 while acadCalendarAddEvent is off, and writes nothing', async () => {
    switches(['acadCalendarEventDetail']);
    const { service, ddb } = setup();
    await expect(service.addEvent(SCHOOL, fair, ctx('principal-u'))).rejects.toBeInstanceOf(NotFoundException);
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it.each([
    ['principal-u', ['school', 'club', 'drill', 'deadline', 'staff_meeting']],
    ['vp-u', ['school', 'club', 'drill', 'deadline', 'staff_meeting']],
    ['acct-u', ['fees']],
  ])('%s adds only its kinds', async (user, allowed) => {
    for (const kind of ['school', 'club', 'drill', 'deadline', 'staff_meeting', 'fees'] as const) {
      const { service, ddb } = setup();
      const dto: AddCalendarEventDto = { ...fair, kind, audience: kind === 'staff_meeting' ? 'staff' : 'whole_school' };
      const run = service.addEvent(SCHOOL, dto, ctx(user));
      if (allowed.includes(kind)) await expect(run).resolves.toMatchObject({ kind });
      else {
        await expect(run).rejects.toMatchObject({ response: { code: 'CALENDAR_EVENT_ADD_NOT_ALLOWED' } });
        expect(ddb.updateItem).not.toHaveBeenCalled();
      }
    }
  });

  it.each(['staff-u', 'teacher-u', 'nurse-u', 'counselor-u', 'crew-u', 'parent-u', 'student-u', 'stranger'])('%s adds nothing', async (user) => {
    const { service, ddb, audit } = setup();
    await expect(service.addEvent(SCHOOL, fair, ctx(user))).rejects.toBeInstanceOf(ForbiddenException);
    expect(ddb.updateItem).not.toHaveBeenCalled();
    expect(ddb.putItem).not.toHaveBeenCalled();
    expect(audit.emit).not.toHaveBeenCalled();
  });

  it('checks the role at this school, not anywhere in the tenant', async () => {
    const { service, ddb } = setup({ roleSchool: OTHER });
    await expect(service.addEvent(SCHOOL, fair, ctx('principal-u'))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.addEvent(SCHOOL, { ...fair, kind: 'fees', audience: 'whole_school' }, ctx('acct-u'))).rejects.toBeInstanceOf(ForbiddenException);
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it('lets TenantAdmin add at any school of the tenant without a role row there', async () => {
    const { service } = setup({ roles: {} });
    await expect(service.addEvent(SCHOOL, fair, admin)).resolves.toMatchObject({ description: 'Science fair judging' });
  });

  it.each(['school', 'club', 'drill', 'deadline', 'staff_meeting', 'fees'] as const)('lets TenantAdmin add %s', async (kind) => {
    const { service } = setup({ roles: {} });
    const dto: AddCalendarEventDto = { ...fair, kind, audience: kind === 'staff_meeting' ? 'staff' : 'whole_school' };
    await expect(service.addEvent(SCHOOL, dto, admin)).resolves.toMatchObject({ kind });
  });
});

describe('add one event: the write', () => {
  it('appends to the day without touching its other events, and answers the event as the range read gives it', async () => {
    const sports: CalendarEvent = { eventType: 'school_program', description: 'Sports day', isAllDay: true, audience: 'all' };
    const { service, day, items } = setup({ events: [sports] });
    const item = await service.addEvent(SCHOOL, fair, ctx('principal-u'));
    expect(day()!.calendarEvents).toEqual([sports, { eventType: 'school_program', description: 'Science fair judging', isAllDay: false, startTime: '12:30', endTime: '13:00', audience: 'all' }]);
    expect(item).toMatchObject({
      date: DATE, eventKey: eventKeysFor(day()!.calendarEvents)[1], eventType: 'school_program', description: 'Science fair judging',
      startTime: '12:30', endTime: '13:00', audience: 'all', location: 'Gym', kind: 'school', notes: 'Judges meet at the door', addedByMe: true,
    });
    expect(items.get(CalendarEventKeys.detail(SCHOOL, DATE, item.eventKey))).toMatchObject({ kind: 'school', addedBy: 'principal-u', location: 'Gym' });
    const read = await (service.listDay(SCHOOL, DATE, ctx('vp-u')) as Promise<CalendarDayEventsDto>);
    expect(read.items[1]).toMatchObject({ eventKey: item.eventKey, location: 'Gym', kind: 'school', notes: 'Judges meet at the door', addedByMe: false });
  });

  it('writes the plain school day first when the sparse calendar has no row', async () => {
    const { service, calendarDates, day } = setup();
    await service.addEvent(SCHOOL, fair, ctx('principal-u'));
    expect(calendarDates.ensureDayRow).toHaveBeenCalledWith(SCHOOL, DATE, expect.anything());
    expect(day()!.calendarEvents.map((e) => e.eventType)).toEqual(['instructional_day', 'school_program']);
  });

  it('keeps both of two adds to the same day', async () => {
    const { service, day } = setup({ events: [] });
    await Promise.all([
      service.addEvent(SCHOOL, fair, ctx('principal-u')),
      service.addEvent(SCHOOL, { ...fair, kind: 'club', title: 'Chess club' }, ctx('vp-u')),
    ]);
    expect(day()!.calendarEvents.map((e) => e.description).sort()).toEqual(['Chess club', 'Science fair judging']);
  });

  it('gives one of two adds of the same title at the same moment a 409, so no two events share a key', async () => {
    const { service, day, items } = setup({ events: [] });
    const results = await Promise.allSettled([
      service.addEvent(SCHOOL, fair, ctx('principal-u')),
      service.addEvent(SCHOOL, fair, ctx('vp-u')),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(ConflictException);
    expect(day()!.calendarEvents).toHaveLength(1);
    const winner = (results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>).value;
    expect(items.get(CalendarEventKeys.detail(SCHOOL, DATE, winner.eventKey)).addedBy).toBe(results[0].status === 'fulfilled' ? 'principal-u' : 'vp-u');
  });

  it('refuses the same title twice on a day (409), so a double tap adds one', async () => {
    const { service, day } = setup();
    await service.addEvent(SCHOOL, fair, ctx('principal-u'));
    await expect(service.addEvent(SCHOOL, { ...fair, title: ' science FAIR judging ' }, ctx('vp-u'))).rejects.toBeInstanceOf(ConflictException);
    expect(day()!.calendarEvents.filter((e) => e.eventType === 'school_program')).toHaveLength(1);
  });

  it('stores staff-only as the faculty audience, which families and students never get', async () => {
    const { service, day } = setup();
    await service.addEvent(SCHOOL, { ...fair, kind: 'staff_meeting', title: 'Staff meeting', audience: 'staff' }, ctx('principal-u'));
    const events = day()!.calendarEvents;
    expect(events[1]).toMatchObject({ eventType: 'other', audience: 'faculty' });
    for (const role of ['Parent', 'Student'] as const) {
      expect(filterCalendarEventsForFamily(events, resolveFamilyViewerScope([role])!)).not.toContainEqual(events[1]);
    }
    const parent = await service.listDay(SCHOOL, DATE, ctx('parent-u'));
    expect(parent).toEqual({ schoolId: SCHOOL, date: DATE, view: 'family', items: [] });
  });

  it('gives families of a whole-school event its place only, never its notes or kind', async () => {
    const { service } = setup();
    const item = await service.addEvent(SCHOOL, fair, ctx('principal-u'));
    const parent = await service.listDay(SCHOOL, DATE, ctx('parent-u'));
    expect(parent).toEqual({
      schoolId: SCHOOL, date: DATE, view: 'family',
      items: [{ eventKey: item.eventKey, date: DATE, eventType: 'school_program', isAllDay: false, startTime: '12:30', endTime: '13:00', location: 'Gym' }],
    });
    expect(JSON.stringify(parent)).not.toMatch(/Judges|notes|kind/);
  });

  it('writes an audit entry without the title, place or notes', async () => {
    const { service, audit } = setup();
    await service.addEvent(SCHOOL, fair, ctx('principal-u'));
    expect(audit.emit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'create', targetEntity: 'CALENDAR_DATE' }));
    expect(JSON.stringify(audit.emit.mock.calls)).not.toMatch(/Science|Gym|Judges/);
  });
});

describe('add one event: undo', () => {
  async function added(user = 'acct-u') {
    const s = setup({ events: [{ eventType: 'holiday', description: 'Winter break', isAllDay: true }] });
    const item = await s.service.addEvent(SCHOOL, { ...fair, kind: 'fees', title: 'Activities fee due', audience: 'whole_school' }, ctx(user));
    s.audit.emit.mockClear();
    return { ...s, item };
  }

  it('lets the person who added it take it off, with its detail row, and leaves the rest of the day', async () => {
    const { service, day, items, item, audit } = await added();
    await service.removeEvent(SCHOOL, DATE, item.eventKey, ctx('acct-u'));
    expect(day()!.calendarEvents).toEqual([{ eventType: 'holiday', description: 'Winter break', isAllDay: true }]);
    expect(items.has(CalendarEventKeys.detail(SCHOOL, DATE, item.eventKey))).toBe(false);
    expect(audit.emit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'delete' }));
  });

  it('still lets the adder undo after a leader set its place, and keeps its kind and notes', async () => {
    const { service, day, items, item } = await added();
    await service.putDetail(SCHOOL, DATE, item.eventKey, { location: 'Front office' }, ctx('principal-u'));
    expect(items.get(CalendarEventKeys.detail(SCHOOL, DATE, item.eventKey))).toMatchObject({ location: 'Front office', kind: 'fees', notes: 'Judges meet at the door', addedBy: 'acct-u' });
    await service.removeEvent(SCHOOL, DATE, item.eventKey, ctx('acct-u'));
    expect(day()!.calendarEvents).toHaveLength(1);
  });

  it('takes the seen marks off with the event', async () => {
    const { service, items, item } = await added();
    await service.markSeen(SCHOOL, DATE, item.eventKey, ctx('principal-u'));
    expect([...items.keys()].some((k) => k.includes('#SEEN#'))).toBe(true);
    await service.removeEvent(SCHOOL, DATE, item.eventKey, ctx('acct-u'));
    expect([...items.keys()].some((k) => k.includes('#SEEN#'))).toBe(false);
  });

  it.each([['principal-u', ctx('principal-u')], ['vp-u', ctx('vp-u')], ['TenantAdmin', admin]])('lets %s at the school take it off', async (_n, who) => {
    const { service, day, item } = await added();
    await service.removeEvent(SCHOOL, DATE, item.eventKey, who);
    expect(day()!.calendarEvents).toHaveLength(1);
  });

  it.each(['staff-u', 'teacher-u', 'parent-u'])('refuses %s, who did not add it, and changes nothing', async (user) => {
    const { service, day, ddb, item } = await added();
    ddb.updateItem.mockClear();
    await expect(service.removeEvent(SCHOOL, DATE, item.eventKey, ctx(user))).rejects.toBeInstanceOf(ForbiddenException);
    expect(ddb.updateItem).not.toHaveBeenCalled();
    expect(day()!.calendarEvents).toHaveLength(2);
  });

  it('refuses an accountant who did not add it (403 CALENDAR_EVENT_NOT_YOURS)', async () => {
    const { service } = setup();
    const item = await service.addEvent(SCHOOL, { ...fair, kind: 'club', title: 'Chess club' }, ctx('principal-u'));
    await expect(service.removeEvent(SCHOOL, DATE, item.eventKey, ctx('acct-u'))).rejects.toMatchObject({ response: { code: 'CALENDAR_EVENT_NOT_YOURS' } });
  });

  it('never takes off an event that was not added here, such as No school', async () => {
    const { service, day } = await added();
    const [holidayKey] = eventKeysFor(day()!.calendarEvents);
    await expect(service.removeEvent(SCHOOL, DATE, holidayKey, ctx('principal-u'))).rejects.toMatchObject({ response: { code: 'CALENDAR_EVENT_USE_DAY_EDIT' } });
    expect(day()!.calendarEvents).toHaveLength(2);
  });

  it('removes the right entry when the day was re-ordered after it was added', async () => {
    const { service, day, item } = await added();
    day()!.calendarEvents.reverse();
    await service.removeEvent(SCHOOL, DATE, item.eventKey, ctx('acct-u'));
    expect(day()!.calendarEvents).toEqual([{ eventType: 'holiday', description: 'Winter break', isAllDay: true }]);
  });

  it('is 404 for an unknown key or another school, and 404 while the switch is off', async () => {
    const { service, item } = await added();
    await expect(service.removeEvent(OTHER, DATE, item.eventKey, admin)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.removeEvent(SCHOOL, DATE, 'other.0000000000.0', ctx('acct-u'))).rejects.toBeInstanceOf(NotFoundException);
    switches(['acadCalendarEventDetail']);
    await expect(service.removeEvent(SCHOOL, DATE, item.eventKey, ctx('acct-u'))).rejects.toMatchObject({ response: { code: 'CALENDAR_ADD_EVENT_OFF' } });
  });
});
