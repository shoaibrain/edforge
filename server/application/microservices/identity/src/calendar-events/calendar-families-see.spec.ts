/**
 * "Families see it": an event with `familiesSee: false` reaches no parent or
 * student route, staff still get it, and no writer that replaces a day's
 * events loses the mark.
 */
import 'reflect-metadata';
import { calendarEventSchema } from '@aibrains/shared-types';
import { BadRequestException } from '@nestjs/common';
import { tenantFlagKey } from '@app/common-utils';
import { AcademicYearsService } from '../academic-years/academic-years.service';
import { CalendarBlockService } from '../calendar-blocks/calendar-block.service';
import { CalendarFeedsService } from '../calendar-feeds/calendar-feeds.service';
import { CalendarDateService } from '../schools/calendar-date.service';
import { CalendarDateKeyBuilder, createCalendarDateEntity, type CalendarEvent } from '../common/entities/calendar-date.entity';
import { CalendarBlockKeyBuilder } from '../common/entities/calendar-block.entity';
import { EntityKeyBuilder, type GlobalRole, type RequestContext } from '../common/entities/base.entity';
import { CalendarEventDetailService } from './calendar-event-detail.service';
import { addCalendarEventSchema, changeStamp, type AddCalendarEventDto } from './calendar-event-detail';

const TENANT = 'tenant-1';
const SCHOOL = 'school-1';
const YEAR = 'ay-1';
const DATE = '2027-02-11';

const ctx = (userId: string, globalRole: GlobalRole = 'User' as GlobalRole): RequestContext =>
  ({ tenantId: TENANT, userId, email: 'x@example.edu', globalRole, jwtToken: 'jwt' });
const admin = ctx('admin', 'TenantAdmin' as GlobalRole);
const FAMILY = ['parent-u', 'student-u'];

const secret: CalendarEvent = { eventType: 'school_program', description: 'Governors visit', isAllDay: true, familiesSee: false };
const open: CalendarEvent = { eventType: 'school_program', description: 'Science fair', isAllDay: true, audience: 'all' };
const unmarked = ({ familiesSee: _, ...e }: CalendarEvent): CalendarEvent => e;

const switches = (on: string[]) => {
  process.env.CORE_FLAGS_JSON = JSON.stringify({ identity: Object.fromEntries(on.map((f) => [tenantFlagKey(f as never, TENANT), 'on'])) });
};
const ALL_ON = ['acadCalendarAddEvent', 'acadCalendarEventDetail', 'acadCalendarFamilyVisibility'];
beforeEach(() => switches(ALL_ON));
afterEach(() => { delete process.env.CORE_FLAGS_JSON; });

const dayRow = (date: string, events: CalendarEvent[], extra: Record<string, unknown> = {}) => createCalendarDateEntity(TENANT, SCHOOL, {
  date, academicYearId: YEAR, calendarEvents: events, isInstructionalDay: true, isHoliday: false, isWeekend: false,
  dayOfWeek: 'thursday', createdAt: 't', createdBy: 'u', updatedAt: 't', updatedBy: 'u', version: 1, ...extra,
} as never);

/** An in-memory table for one tenant (plus the feed token rows). */
function table(seed: Array<Record<string, any>> = []) {
  const rows = new Map<string, any>();
  const put = (row: any) => { rows.set(row.entityKey, structuredClone(row)); };
  seed.forEach(put);
  for (const userId of FAMILY) {
    put({ entityKey: EntityKeyBuilder.roleAssignment(userId, SCHOOL), role: userId === 'parent-u' ? 'Parent' : 'Student', isActive: true });
    put({ entityKey: EntityKeyBuilder.user(userId), userId, globalRole: 'User', status: 'active' });
  }
  put({ entityKey: EntityKeyBuilder.school(SCHOOL), name: 'Sample School', status: 'active' });
  const startsWith = (prefix: string) => structuredClone([...rows.values()].filter((r) => r.entityKey.startsWith(prefix)));
  const byYear = () => structuredClone([...rows.values()].filter((r) => r.entityType === 'CALENDARDATE'));
  const db = {
    rows,
    getClient: jest.fn(async () => ({})),
    getSystemClient: jest.fn(() => ({})),
    getTableName: () => 't',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => structuredClone(rows.get(key) ?? null)),
    putItem: jest.fn(async (_c: unknown, item: any, condition?: string) => {
      if (condition === 'attribute_not_exists(entityKey)' && rows.has(item.entityKey)) {
        throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
      }
      put(item);
    }),
    deleteItem: jest.fn(async (_c: unknown, _t: string, key: string) => { rows.delete(key); }),
    updateItem: jest.fn(async (_c: unknown, _t: string, key: string, expr: string, values: any) => {
      const row = rows.get(key);
      if (expr.includes('list_append')) row.calendarEvents = [...(row.calendarEvents ?? []), ...values[':added']];
      else if (values[':calendarEvents']) row.calendarEvents = structuredClone(values[':calendarEvents']);
      return structuredClone(row);
    }),
    batchWriteItems: jest.fn(async (_c: unknown, requests: any[]) => {
      for (const r of requests) {
        if (r.PutRequest) put(r.PutRequest.Item);
        else rows.delete(r.DeleteRequest.Key.entityKey);
      }
    }),
    transactWrite: jest.fn(async (_c: unknown, items: any[]) => { items.forEach((i) => i.Put && put(i.Put.Item)); }),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string) => ({ items: startsWith(prefix), hasMore: false })),
    queryKeyRange: jest.fn(async (_c: unknown, _t: string, from: string, to: string) => ({
      items: structuredClone([...rows.values()].filter((r) => r.entityKey >= from && r.entityKey <= to)),
    })),
    queryGSI: jest.fn(async (_c: unknown, index: string, pk: string) => ({
      items: index === 'GSI9' ? byYear().filter((r: any) => `BLOCK#${r.blockId}` === pk) : byYear(), hasMore: false,
    })),
    batchGetItemsReportingUnread: jest.fn(async () => ({ items: [], unread: [] })),
  };
  const stored = (date = DATE): CalendarEvent[] => rows.get(CalendarDateKeyBuilder.calendarDate(SCHOOL, date))?.calendarEvents ?? [];
  return { db, rows, stored };
}

const audit = { emit: jest.fn() };
const year = { yearId: YEAR, startDate: '2027-01-01', endDate: '2027-12-31' };
const years = { getAcademicYear: jest.fn(async () => year), getCurrentAcademicYear: jest.fn(async () => year), listGradingPeriods: jest.fn(async () => ({ items: [] })) };
const calendar = { getOrCreateDefaultCalendar: jest.fn(async () => ({ calendarId: 'cal-1' })) };
const dates = (db: any, ay: any = years) => new CalendarDateService(db, ay, {} as never, calendar as never, audit as never);
const details = (db: any) => new CalendarEventDetailService(db, audit as never, { ensureDayRow: jest.fn(async () => structuredClone(db.rows.get(CalendarDateKeyBuilder.calendarDate(SCHOOL, DATE)))) } as never);
const titles = (events: Array<{ description?: string }>) => events.map((e) => e.description);

async function feed(t: ReturnType<typeof table>, userId: string): Promise<string> {
  const service = new CalendarFeedsService(t.db as never);
  const events = await service.events({} as never, TENANT, SCHOOL, '2027-01-01', '2027-12-31', { isParent: userId === 'parent-u', isStudent: userId === 'student-u' });
  return events.map((e) => e.summary).join(' | ');
}

describe.each(FAMILY)('a hidden event, read by %s', (userId) => {
  const seeded = () => table([dayRow(DATE, [secret, open])]);
  const family = ctx(userId);

  it('is not in the day, the list, the stats or a filter by its type', async () => {
    const { db } = seeded();
    const service = dates(db);
    expect(titles((await service.getCalendarDate(SCHOOL, DATE, family)).calendarEvents)).toEqual(['Science fair']);
    const list = await service.listCalendarDates(SCHOOL, { from: DATE, to: DATE }, family);
    expect(titles(list.items[0].calendarEvents)).toEqual(['Science fair']);
    expect(JSON.stringify(await service.getCalendarStats(SCHOOL, YEAR, family))).not.toContain('Governors');
    const only = dates(table([dayRow(DATE, [secret])]).db);
    expect((await only.listCalendarDates(SCHOOL, { from: DATE, to: DATE, eventType: 'school_program' }, family)).items).toEqual([]);
  });

  it('gives no place for it, on the day or over a range', async () => {
    const t = seeded();
    const staff = await details(t.db).listDay(SCHOOL, DATE, admin) as any;
    for (const item of staff.items) await details(t.db).putDetail(SCHOOL, DATE, item.eventKey, { location: 'Library' }, admin);
    const day = await details(t.db).listDay(SCHOOL, DATE, family) as any;
    const range = await details(t.db).listRange(SCHOOL, DATE, DATE, family) as any;
    for (const answer of [day, range]) {
      expect(answer.items).toHaveLength(1);
      expect(JSON.stringify(answer)).not.toContain('familiesSee');
    }
  });

  it('is not in the subscription feed, even when a holiday row has the same name', async () => {
    const t = table([
      dayRow(DATE, [secret, open]),
      dayRow('2027-02-12', [{ ...secret, description: 'Inset day' }]),
      { entityKey: `SCHOOL#${SCHOOL}#YEAR#${YEAR}#HOLIDAY#2027-02-12`, entityType: 'HOLIDAY', holidayId: 'h1', name: 'Inset day', date: '2027-02-12' },
    ]);
    const text = await feed(t, userId);
    expect(text).toContain('Science fair');
    expect(text).not.toContain('Governors');
    expect(text).not.toContain('Inset day');
  });

  it('staff still get it, marked', async () => {
    const { db } = seeded();
    const day = await dates(db).getCalendarDate(SCHOOL, DATE, admin);
    expect(day.calendarEvents).toHaveLength(2);
    const items = (await details(db).listDay(SCHOOL, DATE, admin) as any).items;
    expect(items[0].familiesSee).toBe(false);
    expect(items[1]).not.toHaveProperty('familiesSee');
  });
});

describe('add one event', () => {
  const dto: AddCalendarEventDto = { kind: 'school', title: 'Governors visit', date: DATE, isAllDay: true, audience: 'whole_school', notes: 'Staff only note', familiesSee: false };

  it('stores the mark, and no family read carries the event or its notes', async () => {
    const t = table([dayRow(DATE, [open])]);
    const added = await details(t.db).addEvent(SCHOOL, dto, admin);
    expect(added.familiesSee).toBe(false);
    for (const userId of FAMILY) {
      const seen = JSON.stringify([await dates(t.db).getCalendarDate(SCHOOL, DATE, ctx(userId)), await details(t.db).listDay(SCHOOL, DATE, ctx(userId))]);
      expect(seen + await feed(t, userId)).not.toMatch(/Governors|Staff only note/);
    }
  });

  it('refuses hiding while the switch is off, and takes "shown" either way', async () => {
    switches(['acadCalendarAddEvent']);
    const t = table([dayRow(DATE, [open])]);
    await expect(details(t.db).addEvent(SCHOOL, dto, admin)).rejects.toMatchObject({ response: { code: 'CALENDAR_FAMILIES_SEE_OFF' } });
    expect(t.stored()).toHaveLength(1);
    await details(t.db).addEvent(SCHOOL, { ...dto, familiesSee: true }, admin);
    expect(t.stored()[1]).not.toHaveProperty('familiesSee');
  });

  it('refuses an event for staff that families would see', () => {
    expect(addCalendarEventSchema.safeParse({ ...dto, audience: 'staff', familiesSee: true }).success).toBe(false);
  });

  it('leaves the change stamp of a shown event as it was', () => {
    expect(changeStamp(open)).toBe(changeStamp({ ...open, familiesSee: true }));
    expect(changeStamp(open)).not.toBe(changeStamp({ ...open, familiesSee: false }));
  });
});

it('the day-write request schema keeps the field (a stripped field would read as "not sent")', () => {
  expect(calendarEventSchema.parse({ eventType: 'other', familiesSee: true }).familiesSee).toBe(true);
});

describe('day writes keep the mark', () => {
  const seeded = () => table([dayRow(DATE, [secret, open])]);
  const save = (t: ReturnType<typeof table>, events: CalendarEvent[]) => dates(t.db).updateCalendarDate(SCHOOL, DATE, { calendarEvents: events }, admin);
  const hidden = (events: CalendarEvent[]) => events.filter((e) => e.familiesSee === false).map((e) => e.description);

  it('PATCH from a screen that does not know the field', async () => {
    const t = seeded();
    await save(t, [unmarked(secret), open]);
    expect(hidden(t.stored())).toEqual(['Governors visit']);
  });

  it('PATCH that renames the hidden event, with the switch off too', async () => {
    switches([]);
    const t = seeded();
    await save(t, [{ ...unmarked(secret), description: 'Governors (moved)' }, open]);
    expect(hidden(t.stored())).toEqual(['Governors (moved)']);
  });

  it('PATCH that drops the hidden event and adds an unrelated one of another type', async () => {
    const t = seeded();
    await save(t, [open, { eventType: 'holiday', description: 'Founders day', isAllDay: true }]);
    expect(hidden(t.stored())).toEqual([]);
  });

  it('PATCH that retypes the hidden event, same title', async () => {
    const t = seeded();
    await save(t, [{ ...unmarked(secret), eventType: 'other' }, open]);
    expect(hidden(t.stored())).toEqual(['Governors visit']);
  });

  it('two stored events of one title: the unmarked one is hidden if either was', async () => {
    const t = table([dayRow(DATE, [secret, unmarked(secret)])]);
    await save(t, [unmarked(secret), unmarked(secret)]);
    expect(t.stored().every((e) => e.familiesSee === false)).toBe(true);
  });

  it('`familiesSee: true` shows it again, with the switch off', async () => {
    switches([]);
    const t = seeded();
    await save(t, [{ ...secret, familiesSee: true }, open]);
    expect(hidden(t.stored())).toEqual([]);
  });

  it('switch off: sending a stored mark back is taken, newly hiding is refused', async () => {
    switches([]);
    const t = seeded();
    await save(t, [secret, open]);
    await expect(save(t, [secret, { ...open, familiesSee: false }])).rejects.toBeInstanceOf(BadRequestException);
    await expect(dates(t.db).bulkUpdateCalendarDates(SCHOOL, { dates: [DATE], updates: { calendarEvents: [{ ...open, familiesSee: false }] } } as never, admin))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(hidden(t.stored())).toEqual(['Governors visit']);
  });

  it('bulk update', async () => {
    const t = seeded();
    await dates(t.db).bulkUpdateCalendarDates(SCHOOL, { dates: [DATE], updates: { calendarEvents: [unmarked(secret)] } } as never, admin);
    expect(hidden(t.stored())).toEqual(['Governors visit']);
  });

  it('create and bulk create over a stored day', async () => {
    const body = { date: DATE, calendarEvents: [unmarked(secret)], isInstructionalDay: true } as never;
    const one = seeded();
    await dates(one.db).createCalendarDate(SCHOOL, YEAR, body, admin);
    expect(hidden(one.stored())).toEqual(['Governors visit']);
    const many = seeded();
    await dates(many.db).bulkCreateCalendarDates(SCHOOL, YEAR, [body], admin);
    expect(hidden(many.stored())).toEqual(['Governors visit']);
  });
});

describe('server writers keep the mark', () => {
  it.each(['merge', 'replace'])('generate calendar (%s)', async (mode) => {
    const holiday: CalendarEvent = { eventType: 'holiday', description: 'Founders day', isAllDay: true, familiesSee: false };
    const system = { createdBy: 'SYSTEM', updatedBy: 'SYSTEM' };
    const t = table([dayRow(DATE, [holiday], { ...system, isHoliday: true })]);
    await dates(t.db).generateCalendar(SCHOOL, YEAR, { startDate: DATE, endDate: DATE, mode, schoolDays: ['thursday'], holidays: [{ date: DATE, name: 'Founders day', eventType: 'holiday' }] } as never, admin);
    expect(t.stored()).toEqual([expect.objectContaining({ description: 'Founders day', familiesSee: false })]);
  });

  const block = {
    entityKey: CalendarBlockKeyBuilder.calendarBlock(SCHOOL, 'b1'), blockId: 'b1', schoolId: SCHOOL, academicYearId: YEAR, blockName: 'Retreat',
    blockDescriptor: 'public_holiday', startDate: DATE, endDate: DATE, childEventType: 'holiday', version: 1,
  };
  const child = dayRow(DATE, [{ eventType: 'holiday', description: 'Retreat', isAllDay: true, familiesSee: false }], { blockId: 'b1', blockName: 'Retreat' });

  it('a block renamed and lengthened', async () => {
    const t = table([block, child]);
    const service = new CalendarBlockService(t.db as never, audit as never, years as never);
    await service.updateBlock(SCHOOL, 'b1', { blockName: 'Staff retreat', endDate: '2027-02-12' } as never, admin);
    for (const date of [DATE, '2027-02-12']) expect(t.stored(date)[0]).toMatchObject({ description: 'Staff retreat', familiesSee: false });
  });

  const system = { createdBy: 'SYSTEM', updatedBy: 'SYSTEM' };
  const layBlock = async (stored: CalendarEvent) => {
    const t = table([dayRow(DATE, [stored], system)]);
    const service = new CalendarBlockService(t.db as never, audit as never, years as never);
    await service.createBlock({ schoolId: SCHOOL, academicYearId: YEAR, blockName: 'Winter break', blockDescriptor: 'public_holiday', startDate: DATE, endDate: DATE, childEventType: 'holiday' } as never, admin);
    return t.stored();
  };

  it('a block laid over a generated day with the same hidden title', async () => {
    expect(await layBlock({ ...secret, description: 'Winter break' })).toEqual([expect.objectContaining({ description: 'Winter break', familiesSee: false })]);
  });

  it.each([
    ['of another type', secret],
    ['of the same type', { ...secret, eventType: 'holiday' } as CalendarEvent],
  ])('a block laid over an unrelated hidden event %s is shown to families', async (_label, stored) => {
    const events = await layBlock(stored);
    expect(events).toEqual([expect.objectContaining({ description: 'Winter break' })]);
    expect(events[0]).not.toHaveProperty('familiesSee');
  });

  it.each([
    ['of another type', secret],
    ['of the same type', { ...secret, eventType: 'holiday' } as CalendarEvent],
  ])('generate (replace): a holiday over an unrelated hidden event %s is shown to families', async (_label, stored) => {
    const t = table([dayRow(DATE, [stored], system)]);
    await dates(t.db).generateCalendar(SCHOOL, YEAR, { startDate: DATE, endDate: DATE, mode: 'replace', schoolDays: ['thursday'], holidays: [{ date: DATE, name: 'Founders day', eventType: 'holiday' }] } as never, admin);
    expect(t.stored()).toEqual([expect.objectContaining({ description: 'Founders day' })]);
    expect(t.stored()[0]).not.toHaveProperty('familiesSee');
  });

  it('a replaced block with an unrelated hidden event on its day stays shown', async () => {
    const t = table([block, dayRow(DATE, [{ eventType: 'holiday', description: 'Retreat', isAllDay: true }, secret], { blockId: 'b1', blockName: 'Retreat' })]);
    const service = new CalendarBlockService(t.db as never, audit as never, years as never);
    await service.updateBlock(SCHOOL, 'b1', { endDate: '2027-02-12' } as never, admin);
    expect(t.stored('2027-02-12')[0]).not.toHaveProperty('familiesSee');
  });

  it('exam sync, when the exam dates move', async () => {
    const exam: CalendarEvent = { eventType: 'exam_window', description: 'Spring exam', isAllDay: true, sourceTermId: 'term-1', familiesSee: false };
    const t = table([dayRow(DATE, [exam, open])]);
    const service = Object.assign(Object.create(AcademicYearsService.prototype), { dynamoDBClient: t.db, logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } });
    await service.syncExamWindowEvents(SCHOOL, YEAR, 'term-1', 'Spring', DATE, DATE, '2027-02-18', '2027-02-18', admin);
    expect(t.stored('2027-02-18')).toEqual([expect.objectContaining({ sourceTermId: 'term-1', familiesSee: false })]);
  });
});
