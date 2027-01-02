/**
 * A school changes its school week from a date while a year is open: earlier
 * days keep their record, later ordinary days follow the new week, and two
 * saves, a repeated save or a save that stops halfway leave no wrong day.
 */
import { BadRequestException, ConflictException } from '@nestjs/common';
import { SchoolsService } from './schools.service';
import { applyWeekChange, WEEK_CHANGE_STALE_MS } from './school-week-change';
import type { RequestContext } from '../common/entities/base.entity';
import { classifyDays, meetsOn } from '../../../academics/src/common/school-calendar';
import { attendanceWriteBlock, sectionsDueOn } from '../../../academics/src/common/section-operational';
import { instructionalDates } from '../../../../../lib/analytics/lambda/report-aggregator/attendance-days';

const T = 'tenant-1';
const S = 'school-1';
const YEAR = 'year-1';
const CONFIG = `SCHOOL#${S}#CONFIG`;
const SUN_FRI = [0, 1, 2, 3, 4, 5];
const MON_FRI = [1, 2, 3, 4, 5];
const admin: RequestContext = { userId: 'admin-1', tenantId: T, email: 'a@example.test', globalRole: 'TenantAdmin', jwtToken: 'jwt' };

// Wednesday 2026-12-30; 2027-01-03 and 2027-01-10 are Sundays.
const NOW = new Date('2026-12-30T06:00:00Z');
const FROM = '2027-01-01';

const raced = () => Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' });
const clone = <X>(x: X): X => JSON.parse(JSON.stringify(x));

/** The DynamoDB behaviour the change relies on: conditions, SET, REMOVE. */
function table(seed: any[]) {
  const rows = new Map<string, any>(seed.map((r) => [r.entityKey, clone(r)]));
  const failures: Array<(key: string) => boolean> = [];
  const path = (item: any, expr: string, names: Record<string, string>) =>
    expr.split('.').reduce((v, part) => v?.[names[part] ?? part], item);
  const holds = (item: any, condition: string | undefined, values: any, names: Record<string, string>): boolean => {
    if (!condition) return true;
    let m = /^attribute_not_exists\((\S+)\)$/.exec(condition);
    if (m) return path(item, m[1], names) === undefined;
    m = /^attribute_exists\((\S+)\)$/.exec(condition);
    if (m) return path(item, m[1], names) !== undefined;
    m = /^(\S+) = (\S+)$/.exec(condition);
    if (m) return path(item, m[1], names) === values[m[2]];
    throw new Error(`unread condition ${condition}`);
  };
  const db = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => (rows.has(key) ? clone(rows.get(key)) : null)),
    firstMatch: jest.fn(async (_c: unknown, _t: string, prefix: string) =>
      [...rows.values()].find((r) => r.entityKey.startsWith(prefix) && r.entityType === 'ACADEMIC_YEAR' && r.status === 'active')),
    query: jest.fn(async (_c: unknown, _t: string, prefix: string, _f?: string, values?: any) => ({
      items: clone([...rows.values()].filter((r) => r.entityKey.startsWith(prefix) && (!values?.[':et'] || r.entityType === values[':et']))),
      hasMore: false,
    })),
    putItem: jest.fn(async (_c: unknown, item: any, condition?: string) => {
      if (failures.some((f) => f(item.entityKey))) throw new Error('write failed');
      if (condition && rows.has(item.entityKey)) throw raced();
      rows.set(item.entityKey, clone(item));
    }),
    updateItem: jest.fn(async (_c: unknown, _t: string, key: string, expression: string, values: any, condition?: string, names: Record<string, string> = {}) => {
      if (failures.some((f) => f(key))) throw new Error('write failed');
      const item = clone(rows.get(key) ?? {});
      if (!holds(item, condition, values, names)) throw raced();
      const [set, remove] = expression.replace(/^SET /, '').split(' REMOVE ');
      for (const part of set.split(/, (?=[#\w]+ = )/)) {
        const [, name, value] = /^(\S+) = (.+)$/.exec(part)!;
        const add = /^if_not_exists\((\S+), (\S+)\) \+ (\S+)$/.exec(value);
        item[names[name] ?? name] = add ? (path(item, add[1], names) ?? values[add[2]]) + values[add[3]] : clone(values[value]);
      }
      for (const name of remove?.split(', ') ?? []) delete item[names[name] ?? name];
      rows.set(key, item);
      return clone(item);
    }),
  };
  return { db, rows, failures };
}

const day = (date: string, open: boolean, extra: Record<string, unknown> = {}) => ({
  tenantId: T,
  entityKey: `SCHOOL#${S}#DATE#${date}`,
  entityType: 'CALENDARDATE',
  schoolId: S,
  academicYearId: YEAR,
  date,
  isInstructionalDay: open,
  isHoliday: false,
  isWeekend: !open,
  calendarEvents: open
    ? [{ eventType: 'instructional_day', isAllDay: true }]
    : [{ eventType: 'non_instructional_day', description: 'Weekend', isAllDay: true }],
  createdBy: 'SYSTEM',
  updatedBy: 'SYSTEM',
  version: 1,
  ...extra,
});

const session = (id: string, beginDate: string, endDate: string, total: number) => ({
  tenantId: T,
  entityKey: `SCHOOL#${S}#ACADSESSION#${id}`,
  entityType: 'ACADEMIC_SESSION',
  academicSessionId: id,
  schoolId: S,
  beginDate,
  endDate,
  totalInstructionalDays: total,
});

function school(extra: any[] = [], config: Record<string, unknown> = {}) {
  const t = table([
    { tenantId: T, entityKey: CONFIG, entityType: 'CONFIG', schoolId: S, schoolDays: SUN_FRI, version: 3, ...config },
    { tenantId: T, entityKey: `SCHOOL#${S}`, entityType: 'SCHOOL', schoolId: S },
    { tenantId: T, entityKey: `SCHOOL#${S}#YEAR#${YEAR}`, entityType: 'ACADEMIC_YEAR', yearId: YEAR, status: 'active', startDate: '2026-12-20', endDate: '2027-01-16' },
    ...extra,
  ]);
  const audited = { emit: jest.fn().mockResolvedValue(undefined) };
  const service = new SchoolsService(t.db as any, {} as any, audited as any, {} as any, {} as any, {} as any);
  jest.spyOn(service as any, 'assertSchoolReadable').mockResolvedValue(undefined);
  const change = (schoolDays: number[] = MON_FRI, schoolDaysFrom = FROM, more: Record<string, unknown> = {}) =>
    service.updateConfiguration(S, { schoolDays, schoolDaysFrom, ...more } as never, admin);
  const date = (d: string) => t.rows.get(`SCHOOL#${S}#DATE#${d}`);
  return { ...t, service, audited, change, date, config: () => t.rows.get(CONFIG) };
}

beforeEach(() => jest.useFakeTimers({ now: NOW, doNotFake: ['setTimeout', 'nextTick', 'setImmediate'] }));
afterEach(() => jest.useRealTimers());

describe('school week change from a date', () => {
  it('writes down earlier days as they were and leaves later ordinary days to the new week', async () => {
    const t = school();

    await expect(t.change()).resolves.toMatchObject({ schoolDays: SUN_FRI, schoolDaysChange: { from: FROM, schoolDays: MON_FRI } });

    expect(t.date('2026-12-27')).toMatchObject({ isInstructionalDay: true, createdBy: 'admin-1' }); // Sunday, held
    expect(t.date('2026-12-26')).toMatchObject({ isInstructionalDay: false, isWeekend: true }); // Saturday
    expect(t.date('2026-12-31')).toBeDefined();
    expect(t.date('2027-01-03')).toMatchObject({ isInstructionalDay: false, createdBy: 'SYSTEM' });
    expect(t.config()).toMatchObject({ schoolDays: MON_FRI });
    expect(t.config().weekChange).toBeUndefined();
    expect(t.audited.emit).toHaveBeenCalledWith(admin, expect.objectContaining({ severity: 'high' }));
  });

  it('moves generated days from the date and keeps holidays, closures and hand-made exceptions', async () => {
    const t = school([
      day('2026-12-27', true),
      day('2027-01-03', true, { bellScheduleId: 'bell-1' }),
      day('2027-01-10', true, { calendarEvents: [{ eventType: 'instructional_day' }, { eventType: 'exam_window', description: 'Terminal' }] }),
      day('2027-01-04', false, { isWeekend: false, isHoliday: true, calendarEvents: [{ eventType: 'holiday', description: 'Festival' }] }),
      day('2027-01-02', true, { isWeekend: false, updatedBy: 'admin-1' }), // a working Saturday
    ]);

    await t.change();

    expect(t.date('2026-12-27')).toMatchObject({ isInstructionalDay: true, updatedBy: 'admin-1', version: 1 });
    expect(t.date('2027-01-03')).toMatchObject({ isInstructionalDay: false, isWeekend: true, version: 2, updatedBy: 'SYSTEM' });
    expect(t.date('2027-01-03').bellScheduleId).toBeUndefined();
    expect(t.date('2027-01-10').calendarEvents.map((e: any) => e.eventType)).toEqual(['non_instructional_day', 'exam_window']);
    expect(t.date('2027-01-04')).toMatchObject({ isHoliday: true, version: 1 });
    expect(t.date('2027-01-02')).toMatchObject({ isInstructionalDay: true, version: 1 });
  });

  it('opens days the new week adds', async () => {
    const t = school([day('2027-01-02', false)]);
    await t.change([0, 1, 2, 3, 4, 5, 6]);
    expect(t.date('2027-01-02')).toMatchObject({ isInstructionalDay: true, isWeekend: false });
  });

  it('recounts a term that the date falls in and every later one, never an ended one', async () => {
    const t = school([session('ended', '2026-12-20', '2026-12-29', 99), session('now', '2026-12-30', '2027-01-09', 99), session('next', '2027-01-10', '2027-01-16', 99)]);

    await t.change();

    const total = (id: string) => t.rows.get(`SCHOOL#${S}#ACADSESSION#${id}`).totalInstructionalDays;
    expect(total('ended')).toBe(99);
    // Wed 30, Thu 31 as held; then Fri 1, Mon 4 to Fri 8.
    expect(total('now')).toBe(8);
    expect(total('next')).toBe(5);
  });

  it('refuses a date that has begun, is too far ahead or is not a date', async () => {
    const t = school();
    for (const from of ['2026-12-30', '2026-12-01', '2028-02-01', '2027-02-30']) {
      await expect(t.change(MON_FRI, from)).rejects.toMatchObject({ response: { code: 'SCHOOL_DAYS_FROM_INVALID' } });
    }
    await expect(t.change([], FROM)).rejects.toMatchObject({ response: { code: 'SCHOOL_DAYS_REQUIRED' } });
    expect(t.db.putItem).not.toHaveBeenCalled();
    expect(t.config()).toMatchObject({ schoolDays: SUN_FRI, version: 3 });
  });

  it('still refuses a change without a date while a year is open', async () => {
    const t = school();
    await expect(t.service.updateConfiguration(S, { schoolDays: MON_FRI } as never, admin)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('tells the app it can take a start date, and how far ahead', async () => {
    await expect(school().service.getConfiguration(S, admin)).resolves.toMatchObject({ schoolDaysFromMaxDaysAhead: 366 });
  });

  it('is admin only', async () => {
    const t = school();
    await expect(t.service.updateConfiguration(S, { schoolDaysFrom: FROM, attendanceBacklogDays: 5 } as never, { ...admin, globalRole: 'TenantUser' }))
      .rejects.toMatchObject({ response: { code: 'CONFIG_FIELD_ADMIN_ONLY' } });
  });

  it('a stale page changes nothing', async () => {
    const t = school();
    await expect(t.change(MON_FRI, FROM, { expectedVersion: 2 })).rejects.toBeInstanceOf(ConflictException);
    expect(t.db.putItem).not.toHaveBeenCalled();
  });

  it('the same change sent twice writes the days once', async () => {
    const t = school([day('2027-01-03', true)]);
    await t.change();
    const dayWrites = () => t.db.putItem.mock.calls.length + t.db.updateItem.mock.calls.filter((c) => !c[2].endsWith('#CONFIG')).length;
    const written = dayWrites();

    await t.change();

    expect(dayWrites()).toBe(written);
    expect(t.date('2027-01-03').version).toBe(2);
  });

  it('a second change while the first is still writing days is told to wait', async () => {
    const t = school([day('2027-01-02', false), day('2027-01-03', true)]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const put = t.db.putItem.getMockImplementation()!;
    t.db.putItem.mockImplementationOnce(async (...args) => {
      await gate;
      return put(...args);
    });

    const first = t.change(MON_FRI);
    while (t.db.putItem.mock.calls.length === 0) await new Promise(setImmediate);
    await expect(t.change([1, 2, 3, 4, 5, 6])).rejects.toMatchObject({ response: { code: 'SCHOOL_WEEK_CHANGE_IN_PROGRESS' } });
    release();
    await first;

    expect(t.config()).toMatchObject({ schoolDays: MON_FRI });
    expect(t.date('2027-01-02').isInstructionalDay).toBe(false);
    expect(t.date('2027-01-03').isInstructionalDay).toBe(false);
  });

  it('two changes sent together leave days that match the stored week', async () => {
    const t = school([day('2027-01-02', false), day('2027-01-03', true)]);

    const results = await Promise.allSettled([t.change(MON_FRI), t.change([0, 1, 2, 3, 4])]);

    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    const stored: number[] = t.config().schoolDays;
    expect(t.date('2027-01-02').isInstructionalDay).toBe(stored.includes(6));
    expect(t.date('2027-01-03').isInstructionalDay).toBe(stored.includes(0));
    expect(t.config().weekChange).toBeUndefined();
  });

  it('a save that stops halfway keeps the old week, and sending it again finishes it', async () => {
    const t = school([day('2027-01-03', true), day('2027-01-10', true)]);
    t.failures.push((key) => key.endsWith('2027-01-10'));

    await expect(t.change()).rejects.toThrow('write failed');
    expect(t.config()).toMatchObject({ schoolDays: SUN_FRI, weekChange: { from: FROM, schoolDays: MON_FRI } });
    expect(t.date('2026-12-27').isInstructionalDay).toBe(true);

    t.failures.length = 0;
    await expect(t.change()).rejects.toMatchObject({ response: { code: 'SCHOOL_WEEK_CHANGE_IN_PROGRESS' } });
    jest.setSystemTime(new Date(NOW.getTime() + WEEK_CHANGE_STALE_MS + 1));
    await t.change();

    expect(t.date('2027-01-03').isInstructionalDay).toBe(false);
    expect(t.date('2027-01-10').isInstructionalDay).toBe(false);
    expect(t.config()).toMatchObject({ schoolDays: MON_FRI });
    expect(t.config().weekChange).toBeUndefined();
  });

  it('after a save that stopped halfway, choosing the old week puts the moved days back', async () => {
    const t = school([day('2027-01-03', true), day('2027-01-10', true)]);
    t.failures.push((key) => key.endsWith('2027-01-10'));
    await expect(t.change()).rejects.toThrow('write failed');
    t.failures.length = 0;
    jest.setSystemTime(new Date(NOW.getTime() + WEEK_CHANGE_STALE_MS + 1));

    await t.change(SUN_FRI);

    expect(t.date('2027-01-03').isInstructionalDay).toBe(true);
    expect(t.config()).toMatchObject({ schoolDays: SUN_FRI });
    expect(t.config().weekChange).toBeUndefined();
  });

  /** A change from 01-01 that moves 01-03 and then fails, taken over once stale. */
  async function halfway() {
    const t = school([day('2027-01-03', true), day('2027-01-10', true)]);
    t.failures.push((key) => key.endsWith('2027-01-10'));
    await expect(t.change()).rejects.toThrow('write failed');
    t.failures.length = 0;
    jest.setSystemTime(new Date(NOW.getTime() + WEEK_CHANGE_STALE_MS + 1));
    return t;
  }

  it('after a save that stopped halfway, a later date puts the earlier days back', async () => {
    const t = await halfway();
    await t.change(MON_FRI, '2027-01-05');
    expect(t.date('2027-01-03').isInstructionalDay).toBe(true);
    expect(t.date('2027-01-10').isInstructionalDay).toBe(false);
  });

  it('after a save that stopped halfway, withdrawing from a later date leaves no day behind', async () => {
    const t = await halfway();
    await t.change(SUN_FRI, '2027-01-05');
    expect(t.date('2027-01-03').isInstructionalDay).toBe(true);
    expect(t.date('2027-01-10').isInstructionalDay).toBe(true);
    expect(t.config().weekChange).toBeUndefined();
  });

  it('remembers the first halfway save when a second one also stops', async () => {
    const t = await halfway();
    const SUN_THU = [0, 1, 2, 3, 4];
    t.failures.push((key) => key.endsWith('2027-01-03'));
    await expect(t.change(SUN_THU, '2027-01-05')).rejects.toThrow('write failed');
    t.failures.length = 0;
    jest.setSystemTime(new Date(NOW.getTime() + 2 * WEEK_CHANGE_STALE_MS + 2));
    await t.change(SUN_FRI, '2027-01-07');
    expect(t.date('2027-01-01').isInstructionalDay).toBe(true);
    expect(t.date('2027-01-03').isInstructionalDay).toBe(true);
    expect(t.config().weekChange).toBeUndefined();
  });

  it('leaves days that have begun as they are when a halfway save is taken over late', async () => {
    const t = await halfway();
    jest.setSystemTime(new Date('2027-01-04T06:00:00Z'));
    await t.change(SUN_FRI, '2027-01-05');
    expect(t.date('2027-01-03').isInstructionalDay).toBe(false);
    expect(t.date('2027-01-10').isInstructionalDay).toBe(true);
  });

  it('keeps the old week until the date, and lets the change be moved or withdrawn before it', async () => {
    const t = school([day('2027-01-03', true), day('2027-01-10', true)]);
    await expect(t.change()).resolves.toMatchObject({ schoolDaysChange: { from: FROM, schoolDays: MON_FRI } });

    await t.change(MON_FRI, '2027-01-05');
    expect(t.date('2027-01-03').isInstructionalDay).toBe(true);
    expect(t.date('2027-01-10').isInstructionalDay).toBe(false);

    await t.change(SUN_FRI, '2027-01-02');
    expect(t.date('2027-01-10').isInstructionalDay).toBe(true);
    expect(t.config()).toMatchObject({ schoolDays: SUN_FRI });
    expect(t.config().schoolDaysChange).toBeUndefined();
  });

  it('takes a date months ahead, and reads as the old week until it comes', async () => {
    const t = school();
    await t.change(MON_FRI, '2027-06-01');
    // The whole open year is still the old week, now written day by day.
    expect(t.date('2027-01-10').isInstructionalDay).toBe(true);
    await expect(t.service.getConfiguration(S, admin)).resolves.toMatchObject({ schoolDays: SUN_FRI, schoolDaysChange: { from: '2027-06-01' } });

    jest.setSystemTime(new Date('2027-06-02T06:00:00Z'));
    const later = await t.service.getConfiguration(S, admin);
    expect(later.schoolDays).toEqual(MON_FRI);
    expect(later).not.toHaveProperty('schoolDaysChange');
  });

  it('leaves a planned year without a calendar to its own setup', async () => {
    const t = school([{ tenantId: T, entityKey: `SCHOOL#${S}#YEAR#next`, entityType: 'ACADEMIC_YEAR', yearId: 'next', status: 'planning', startDate: '2027-04-01', endDate: '2027-04-10' }]);
    await t.change();
    expect(t.date('2027-04-05')).toBeUndefined();
  });

  it('running the day writes again changes nothing', async () => {
    const t = school([day('2027-01-03', true)]);
    const change = { schoolId: S, from: FROM, previous: [SUN_FRI], next: MON_FRI };
    await applyWeekChange(t.db as any, {} as any, change, admin);
    await expect(applyWeekChange(t.db as any, {} as any, change, admin)).resolves.toEqual({ daysWritten: 0, daysMoved: 0 });
  });
});

describe('reading dates after the week has changed twice', () => {
  const YEAR_DAYS = { startDate: '2026-12-20', endDate: '2027-01-16' };
  const SUN_THU = [0, 1, 2, 3, 4];
  const daily = { classPeriodId: 'period-1', status: 'open' as const, isActive: true, courseId: 'course-1' };

  async function twiceChanged() {
    const t = school();
    await t.change(MON_FRI, '2027-01-01');
    jest.setSystemTime(new Date('2027-01-06T06:00:00Z'));
    await t.change(SUN_THU, '2027-01-10');
    const rows = new Map([...t.rows.values()].filter((r) => r.entityType === 'CALENDARDATE').map((r) => [r.date, r]));
    return { ...t, calendar: rows, open: new Map([...rows].map(([date, r]) => [date, r.isInstructionalDay as boolean])) };
  }

  // [Sunday, Friday] under Sun–Fri, then Mon–Fri, then Sun–Thu.
  const PERIODS = [
    { name: 'before the first change', sunday: ['2026-12-27', true], friday: ['2026-12-25', true] },
    { name: 'between the changes', sunday: ['2027-01-03', false], friday: ['2027-01-08', true] },
    { name: 'after the second change', sunday: ['2027-01-10', true], friday: ['2027-01-15', false] },
  ] as const;

  it.each(PERIODS)('attendance and coverage follow the week in force $name, whatever the week is now', async ({ sunday, friday }) => {
    const t = await twiceChanged();
    for (const [date, open] of [sunday, friday]) {
      for (const now of [SUN_FRI, MON_FRI, SUN_THU]) {
        const marks = t.open.get(date)!;
        expect(marks).toBe(open);
        expect(meetsOn(daily, date, now, marks)).toBe(open);
        if (open) {
          expect(attendanceWriteBlock(daily, date, now)).toBeUndefined();
          expect(sectionsDueOn([daily], date, { schoolWeek: now, registerFlagOn: false, mode: undefined })).toHaveLength(1);
        }
      }
    }
  });

  it('expected days, the calendar and exports count the same days under any current week', async () => {
    const t = await twiceChanged();
    const expected = [
      '2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25',
      '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31',
      '2027-01-01', '2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08',
      '2027-01-10', '2027-01-11', '2027-01-12', '2027-01-13', '2027-01-14',
    ];
    for (const now of [SUN_FRI, MON_FRI, SUN_THU]) {
      expect(instructionalDates(YEAR_DAYS.startDate, YEAR_DAYS.endDate, now, t.open)).toEqual(expected);
      const calendar = classifyDays(YEAR_DAYS.startDate, YEAR_DAYS.endDate, { system: 'gregorian', schoolWeek: now, year: YEAR_DAYS, rows: t.calendar as never });
      expect(calendar.filter((d) => d.isInstructionalDay).map((d) => d.date)).toEqual(expected);
    }
  });

  it('a week written without a date keeps the days already gone', async () => {
    const t = school();
    const year = t.rows.get(`SCHOOL#${S}#YEAR#${YEAR}`);
    year.status = 'completed';

    await t.service.updateConfiguration(S, { schoolDays: MON_FRI } as never, admin);

    expect(t.date('2026-12-27')).toMatchObject({ isInstructionalDay: true, createdBy: 'admin-1' });
    expect(t.date('2027-01-03')).toMatchObject({ isInstructionalDay: false });
    expect(t.config()).toMatchObject({ schoolDays: MON_FRI });
  });

  it('with no stored week, the days gone are kept under the week the school was read with', async () => {
    const t = school([], { schoolDays: undefined });
    t.rows.get(`SCHOOL#${S}#YEAR#${YEAR}`).status = 'completed';

    await t.service.updateConfiguration(S, { schoolDays: SUN_FRI } as never, admin);

    expect(t.date('2026-12-27')).toMatchObject({ isInstructionalDay: false }); // Sunday, closed as it was read
    expect(t.date('2027-01-03')).toMatchObject({ isInstructionalDay: true });
  });
});
