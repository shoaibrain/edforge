/**
 * R4B-11 — shift-profile `bell`: the date's own bell, else the default in
 * effect, else the ClassPeriods' own times; weekday exclusions honoured;
 * null on a day with no classes.
 */
import type { CalendarDateResponseDto } from '@aibrains/shared-types';
import { shiftProfileResponseSchema } from '@aibrains/shared-types';
import { ShiftResolverService } from './shift-resolver.service';
import { mapBellPeriods, withResolvedClassPeriods } from './bell-resolution';
import type { CalendarDateService } from './calendar-date.service';
import type { RequestContext } from '../common/entities';

const SCHOOL = '00000000-0000-0000-0000-00000000000a';
const ctx = { userId: 'u', tenantId: 't', email: 'a@b.c', globalRole: 'TenantAdmin', jwtToken: 'j' } as RequestContext;

const cp = (periodId: string, name: string, sortOrder: number, startTime: string, endTime: string, periodType = 'instructional') => ({
  entityType: 'CLASSPERIOD', periodId, schoolId: SCHOOL, classPeriodName: name, sortOrder, startTime, endTime,
  durationMinutes: 45, periodType, isAcademic: periodType === 'instructional',
});
const CLASS_PERIODS = [cp('cp-1', 'Period 1', 1, '10:00', '10:45'), cp('cp-2', 'Period 2', 2, '10:45', '11:30'), cp('cp-3', 'Period 3', 3, '11:30', '12:15')];

const block = (name: string, periodNumber: number, startTime: string, endTime: string, extra: Record<string, unknown> = {}) => ({
  classPeriodName: name, periodNumber, periodType: 'instructional', startTime, endTime, durationMinutes: 40, isAcademic: true, ...extra,
});
const bell = (id: string, extra: Record<string, unknown>) => ({
  entityType: 'BELLSCHEDULE', bellScheduleId: id, schoolId: SCHOOL, bellScheduleName: id, dayType: 'regular',
  effectiveDate: '2026-04-01', isDefault: false, isActive: true, classPeriods: [], ...extra,
});

const REGULAR = bell('regular', {
  isDefault: true,
  classPeriods: [block('Period 1', 1, '10:00', '10:45'), block('Period 2', 2, '10:45', '11:30'), block('Period 3', 3, '11:30', '12:15')],
});
const EXAM = bell('exam', {
  dayType: 'testing',
  classPeriods: [block('Exam sitting', 9, '10:00', '13:00', { classPeriodId: 'cp-1' })],
});
const HALF = bell('half', {
  dayType: 'half_day',
  classPeriods: [block('Period 1', 1, '10:00', '10:30'), block('Period 2', 2, '10:30', '11:00'), block('Lunch', 0, '11:00', '11:20', { periodType: 'lunch', isAcademic: false })],
});

const day = (date: string, dayOfWeek: string, extra: Partial<CalendarDateResponseDto> = {}): CalendarDateResponseDto => ({
  calendarDateId: `${SCHOOL}::${date}`, schoolId: SCHOOL, academicYearId: 'ay', tenantId: 't', date,
  calendarEvents: [{ eventType: 'instructional_day', isAllDay: true }], isInstructionalDay: true, isHoliday: false, isWeekend: false,
  dayOfWeek: dayOfWeek as CalendarDateResponseDto['dayOfWeek'], createdAt: 'x', updatedAt: 'x', ...extra,
});

function build(cd: CalendarDateResponseDto, schedules: unknown[], classPeriods: unknown[] = CLASS_PERIODS) {
  const query = jest.fn(async (_c: unknown, _t: string, prefix: string) => ({
    items: prefix.includes('#BELL#') ? schedules : prefix.includes('#PERIOD#') ? classPeriods : [],
    hasMore: false,
  }));
  const ddb = { getClient: jest.fn().mockResolvedValue({}), query };
  const cds = { getCalendarDate: jest.fn().mockResolvedValue(cd) } as unknown as CalendarDateService;
  return { svc: new ShiftResolverService(cds, ddb as never), query };
}

describe('shift-profile bell (R4B-11)', () => {
  it('a regular day takes the default schedule in effect, each block mapped to its class period', async () => {
    const { svc } = build(day('2026-07-27', 'monday'), [REGULAR, EXAM, HALF]);
    const r = await svc.resolve(SCHOOL, '2026-07-27', ctx);
    expect(shiftProfileResponseSchema.safeParse(r).success).toBe(true);
    expect(r.bell).toMatchObject({ bellScheduleId: 'regular', name: 'regular', dayType: 'regular', source: 'effective_default' });
    expect(r.bell!.periods.map((p) => [p.classPeriodId, p.startTime, p.endTime, p.order])).toEqual([
      ['cp-1', '10:00', '10:45', 1], ['cp-2', '10:45', '11:30', 2], ['cp-3', '11:30', '12:15', 3],
    ]);
  });

  it("an exam-day bell set on the CalendarDate wins, mapped by explicit classPeriodId", async () => {
    const cd = day('2026-07-28', 'tuesday', { bellScheduleId: 'exam', calendarEvents: [{ eventType: 'exam_window', isAllDay: true }] });
    const { svc } = build(cd, [REGULAR, EXAM]);
    const r = await svc.resolve(SCHOOL, '2026-07-28', ctx);
    expect(r.classification).toBe('exam_day');
    expect(r.bell).toMatchObject({ bellScheduleId: 'exam', dayType: 'testing', source: 'calendar_date' });
    expect(r.bell!.periods).toEqual([
      { classPeriodId: 'cp-1', name: 'Exam sitting', startTime: '10:00', endTime: '13:00', periodType: 'instructional', isAcademic: true, order: 1 },
    ]);
  });

  it('a half-day bell re-times the periods it maps; lunch maps to none; period 3 does not meet', async () => {
    const { svc } = build(day('2026-07-29', 'wednesday', { bellScheduleId: 'half' }), [REGULAR, HALF]);
    const r = await svc.resolve(SCHOOL, '2026-07-29', ctx);
    expect(r.bell!.source).toBe('calendar_date');
    expect(r.bell!.periods.map((p) => [p.classPeriodId, p.name, p.startTime, p.endTime])).toEqual([
      ['cp-1', 'Period 1', '10:00', '10:30'], ['cp-2', 'Period 2', '10:30', '11:00'], [null, 'Lunch', '11:00', '11:20'],
    ]);
  });

  it('an effective-dated switch mid-year: the old default until its end date, then the new regular schedule', async () => {
    const oldBell = bell('old', { ...REGULAR, bellScheduleId: 'old', bellScheduleName: 'old', isDefault: true, endDate: '2026-12-31' });
    const newBell = bell('new', {
      effectiveDate: '2027-01-01',
      classPeriods: [block('Period 1', 1, '09:30', '10:15'), block('Period 2', 2, '10:15', '11:00')],
    });
    const before = await build(day('2026-12-31', 'thursday'), [oldBell, newBell]).svc.resolve(SCHOOL, '2026-12-31', ctx);
    expect(before.bell).toMatchObject({ bellScheduleId: 'old', source: 'effective_default' });
    const after = await build(day('2027-01-04', 'monday'), [oldBell, newBell]).svc.resolve(SCHOOL, '2027-01-04', ctx);
    expect(after.bell).toMatchObject({ bellScheduleId: 'new', source: 'effective_default' });
    expect(after.bell!.periods[0]).toMatchObject({ classPeriodId: 'cp-1', startTime: '09:30' });

    const flagMoved = [{ ...oldBell, isDefault: false }, { ...newBell, isDefault: true }];
    const early = await build(day('2026-12-15', 'tuesday'), flagMoved).svc.resolve(SCHOOL, '2026-12-15', ctx);
    expect(early.bell).toMatchObject({ bellScheduleId: 'old' });
  });

  it('drops a block whose dayOfWeek excludes the weekday', async () => {
    const withFriday = bell('regular', {
      ...REGULAR,
      classPeriods: [block('Period 1', 1, '10:00', '10:45'), block('Period 2', 2, '10:45', '11:30', { dayOfWeek: ['monday', 'tuesday'] })],
    });
    const fri = await build(day('2026-07-31', 'friday'), [withFriday]).svc.resolve(SCHOOL, '2026-07-31', ctx);
    expect(fri.bell!.periods.map((p) => p.classPeriodId)).toEqual(['cp-1']);
    const mon = await build(day('2026-07-27', 'monday'), [withFriday]).svc.resolve(SCHOOL, '2026-07-27', ctx);
    expect(mon.bell!.periods.map((p) => p.classPeriodId)).toEqual(['cp-1', 'cp-2']);
  });

  it.each([
    ['weekend', day('2026-08-01', 'saturday', { isWeekend: true, isInstructionalDay: false })],
    ['holiday', day('2026-10-02', 'friday', { isHoliday: true, isInstructionalDay: false, calendarEvents: [{ eventType: 'holiday', isAllDay: true }] })],
    ['vacation', day('2026-10-05', 'monday', { isInstructionalDay: false, calendarEvents: [{ eventType: 'break', isAllDay: true }] })],
    ['non-instructional day', day('2026-10-06', 'tuesday', { isInstructionalDay: false, calendarEvents: [{ eventType: 'teacher_only_day', isAllDay: true }] as never })],
  ])('a %s gives bell null without reading schedules', async (_label, cd) => {
    const { svc, query } = build(cd, [REGULAR]);
    const r = await svc.resolve(SCHOOL, cd.date, ctx);
    expect(r.bell).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  it("falls back to the class periods' own times when no schedule is in effect", async () => {
    const expired = bell('regular', { ...REGULAR, endDate: '2026-06-30' });
    const r = await build(day('2026-07-27', 'monday', { bellScheduleId: 'deleted-one' }), [expired]).svc.resolve(SCHOOL, '2026-07-27', ctx);
    expect(r.bell).toEqual({
      bellScheduleId: null, name: null, dayType: null, source: 'class_periods',
      periods: [
        { classPeriodId: 'cp-1', name: 'Period 1', startTime: '10:00', endTime: '10:45', periodType: 'instructional', isAcademic: true, order: 1 },
        { classPeriodId: 'cp-2', name: 'Period 2', startTime: '10:45', endTime: '11:30', periodType: 'instructional', isAcademic: true, order: 2 },
        { classPeriodId: 'cp-3', name: 'Period 3', startTime: '11:30', endTime: '12:15', periodType: 'instructional', isAcademic: true, order: 3 },
      ],
    });
  });
});

describe('mapBellPeriods — the block → ClassPeriod rule (#1638 B1)', () => {
  it('explicit id, then a unique name, then a unique start and end; never periodNumber; each class period at most once', () => {
    const periods = [cp('a', 'Maths block', 1, '10:00', '10:45'), cp('b', 'Second', 5, '11:00', '11:45'), cp('c', 'Third', 7, '12:00', '12:45')];
    const mapped = mapBellPeriods([
      block('Anything', 1, '10:00', '10:40', { classPeriodId: 'c' }),
      block('Whatever', 1, '10:40', '11:20'),
      block('second', 9, '11:20', '12:00'),
      block('Third', 3, '12:00', '12:30'),
      block('By time', 2, '10:00', '10:45'),
    ] as never, periods as never);
    expect(mapped.map((m) => m.mappedClassPeriodId)).toEqual(['c', null, 'b', null, 'a']);
  });

  it('D1: a preset numbered from 1 with breaks counted maps each class block to its own period', () => {
    const periods = [cp('p1', 'Period 1', 0, '10:00', '10:45'), cp('p2', 'Period 2', 1, '10:45', '11:30'), cp('p3', 'Period 3', 2, '11:45', '12:30')];
    const mapped = mapBellPeriods([
      block('Period 1', 1, '10:00', '10:45'),
      block('Period 2', 2, '10:45', '11:30'),
      block('Recess', 3, '11:30', '11:45', { periodType: 'recess', isAcademic: false }),
      block('Period 3', 4, '11:45', '12:30'),
    ] as never, periods as never);
    expect(mapped.map((m) => m.mappedClassPeriodId)).toEqual(['p1', 'p2', null, 'p3']);
  });

  it('names are matched before times: a block timed like a class period cannot take the one a later block names', () => {
    const periods = [cp('p1', 'Period 1', 0, '10:00', '10:45'), cp('p2', 'Period 2', 1, '10:45', '11:30')];
    const mapped = mapBellPeriods([
      block('Assembly', 0, '10:00', '10:45', { periodType: 'assembly' }),
      block('Period 1', 1, '10:45', '11:30'),
    ] as never, periods as never);
    expect(mapped.map((m) => m.mappedClassPeriodId)).toEqual([null, 'p1']);
  });

  it('a break never takes a class period, even one named like it or holding an explicit id', () => {
    const periods = [cp('l', 'Lunch', 0, '12:00', '12:30', 'lunch')];
    const mapped = mapBellPeriods([block('Lunch', 0, '12:00', '12:30', { periodType: 'lunch', classPeriodId: 'l' })] as never, periods as never);
    expect(mapped[0].mappedClassPeriodId).toBeNull();
  });

  it('withResolvedClassPeriods stores each class block\'s id and strips a break\'s', () => {
    const periods = [cp('p1', 'Period 1', 0, '10:00', '10:45')];
    const out = withResolvedClassPeriods([
      block('Period 1', 0, '10:00', '10:45'),
      block('Tiffin', 1, '10:45', '11:05', { periodType: 'recess', isAcademic: false, classPeriodId: 'p1' }),
      block('Unknown', 2, '11:05', '11:50'),
    ] as never, periods as never) as Array<{ classPeriodId?: string }>;
    expect(out.map((b) => b.classPeriodId)).toEqual(['p1', undefined, undefined]);
    expect('classPeriodId' in out[1]).toBe(false);
  });
});

describe('shift-profile bell by grade (#1638 B3/B5)', () => {
  const MORNING = bell('morning', {
    gradeLevels: ['PG', 'NUR', '1'],
    startTime: '06:00', endTime: '09:00',
    classPeriods: [block('Period 1', 1, '06:00', '06:40'), block('Period 2', 2, '06:40', '07:20')],
  });
  const SENIOR_EXAM = bell('senior-exam', { dayType: 'testing', gradeLevels: ['10'], classPeriods: [block('Paper', 1, '10:00', '13:00', { classPeriodId: 'cp-1' })] });

  it('a grade with its own bell gets it; any other grade, and no grade, get the school-wide default', async () => {
    const { svc } = build(day('2026-07-27', 'monday'), [REGULAR, MORNING]);
    const nursery = await svc.resolve(SCHOOL, '2026-07-27', ctx, 'nur');
    expect(shiftProfileResponseSchema.safeParse(nursery).success).toBe(true);
    expect(nursery).toMatchObject({ gradeLevel: 'nur', bell: { bellScheduleId: 'morning', source: 'effective_default' } });
    expect(nursery).not.toHaveProperty('gradeBells');
    expect(nursery.bell!.periods.map((p) => [p.classPeriodId, p.startTime])).toEqual([['cp-1', '06:00'], ['cp-2', '06:40']]);
    expect((await svc.resolve(SCHOOL, '2026-07-27', ctx, '7')).bell?.bellScheduleId).toBe('regular');
    expect((await svc.resolve(SCHOOL, '2026-07-27', ctx, 'Class 1')).bell?.bellScheduleId).toBe('morning');
  });

  it('without a grade, the school-wide bell plus each graded bell with its grades, in one read', async () => {
    const { svc, query } = build(day('2026-07-27', 'monday'), [REGULAR, MORNING]);
    const r = await svc.resolve(SCHOOL, '2026-07-27', ctx);
    expect(shiftProfileResponseSchema.safeParse(r).success).toBe(true);
    expect(r.bell?.bellScheduleId).toBe('regular');
    expect(r.gradeBells?.map((g) => [g.gradeLevels, g.bell.bellScheduleId])).toEqual([[['PG', 'NUR', '1'], 'morning']]);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("a school-wide bell set on the date times every grade; a graded one only its grades", async () => {
    const examDay = build(day('2026-07-28', 'tuesday', { bellScheduleId: 'exam' }), [REGULAR, MORNING, EXAM]);
    expect((await examDay.svc.resolve(SCHOOL, '2026-07-28', ctx, 'NUR')).bell?.bellScheduleId).toBe('exam');
    expect((await examDay.svc.resolve(SCHOOL, '2026-07-28', ctx)).gradeBells).toEqual([]);

    const senior = build(day('2026-07-28', 'tuesday', { bellScheduleId: 'senior-exam' }), [REGULAR, MORNING, SENIOR_EXAM]);
    expect((await senior.svc.resolve(SCHOOL, '2026-07-28', ctx, '10')).bell).toMatchObject({ bellScheduleId: 'senior-exam', source: 'calendar_date' });
    expect((await senior.svc.resolve(SCHOOL, '2026-07-28', ctx, '9')).bell?.bellScheduleId).toBe('regular');
    const all = await senior.svc.resolve(SCHOOL, '2026-07-28', ctx);
    expect(all.bell?.bellScheduleId).toBe('regular');
    expect(all.gradeBells?.map((g) => [g.gradeLevels, g.bell.bellScheduleId]).sort()).toEqual([[['10'], 'senior-exam'], [['PG', 'NUR', '1'], 'morning']]);
  });

  it('a graded exam bell serves its grades only on the dates it is set on, never on an ordinary day', async () => {
    const { svc } = build(day('2026-07-27', 'monday'), [REGULAR, SENIOR_EXAM]);
    expect((await svc.resolve(SCHOOL, '2026-07-27', ctx, '10')).bell?.bellScheduleId).toBe('regular');
    expect((await svc.resolve(SCHOOL, '2026-07-27', ctx)).gradeBells).toEqual([]);
  });

  it('a graded bell out of effect falls back to the default', async () => {
    const { svc } = build(day('2026-07-27', 'monday'), [REGULAR, { ...MORNING, endDate: '2026-07-01' }]);
    expect((await svc.resolve(SCHOOL, '2026-07-27', ctx, 'NUR')).bell?.bellScheduleId).toBe('regular');
  });
});

describe('shift-profile range (FE#1254)', () => {
  // Sun 13 Dec .. Sat 19 Dec 2026; the school week is Sunday to Friday.
  const exam = day('2026-12-16', 'wednesday', { bellScheduleId: 'exam', calendarEvents: [{ eventType: 'exam_window', isAllDay: true, description: 'Terminal' }] as CalendarDateResponseDto['calendarEvents'] });
  function buildRange(years: Array<{ yearId: string; startDate: string; endDate: string }>) {
    const query = jest.fn(async (_c: unknown, _t: string, prefix: string) => ({
      items: prefix.includes('#BELL#') ? [REGULAR, EXAM] : prefix.includes('#PERIOD#') ? CLASS_PERIODS : [],
      hasMore: false,
    }));
    const getItem = jest.fn(async (_c: unknown, _t: string, key: string) => (key.endsWith('#CONFIG') ? { schoolDays: [0, 1, 2, 3, 4, 5] } : null));
    const ddb = { getClient: jest.fn().mockResolvedValue({}), query, getItem };
    const cds = {
      getCalendarDate: jest.fn(),
      listCalendarDates: jest.fn().mockResolvedValue({ items: [exam], hasMore: false }),
    } as unknown as CalendarDateService;
    const ays = { listAcademicYears: jest.fn().mockResolvedValue({ items: years }) };
    return { svc: new ShiftResolverService(cds, ddb as never, ays as never), cds, ays, query };
  }

  it('answers every date of the range from one read of each source', async () => {
    const { svc, cds, ays, query } = buildRange([{ yearId: 'ay', startDate: '2026-04-14', endDate: '2027-04-13' }]);
    const r = await svc.resolveRange(SCHOOL, '2026-12-13', '2026-12-19', ctx);
    expect(r.items.map((i) => [i.date, i.classification, i.bell?.bellScheduleId ?? null])).toEqual([
      ['2026-12-13', 'regular', 'regular'],
      ['2026-12-14', 'regular', 'regular'],
      ['2026-12-15', 'regular', 'regular'],
      ['2026-12-16', 'exam_day', 'exam'],
      ['2026-12-17', 'regular', 'regular'],
      ['2026-12-18', 'regular', 'regular'],
      ['2026-12-19', 'weekend', null],
    ]);
    expect(cds.listCalendarDates).toHaveBeenCalledTimes(1);
    expect(cds.listCalendarDates).toHaveBeenCalledWith(SCHOOL, { from: '2026-12-13', to: '2026-12-19', limit: 400 }, ctx);
    expect(ays.listAcademicYears).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(2);
    for (const item of r.items) expect(shiftProfileResponseSchema.safeParse(item).success).toBe(true);
  });

  it('leaves out dates outside every academic year', async () => {
    const { svc } = buildRange([{ yearId: 'ay', startDate: '2026-12-15', endDate: '2027-04-13' }]);
    const r = await svc.resolveRange(SCHOOL, '2026-12-13', '2026-12-19', ctx);
    expect(r.items.map((i) => i.date)).toEqual(['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19']);
  });

  it('matches the single-date read for the same day', async () => {
    const { svc } = buildRange([{ yearId: 'ay', startDate: '2026-04-14', endDate: '2027-04-13' }]);
    const range = await svc.resolveRange(SCHOOL, '2026-12-16', '2026-12-16', ctx);
    const { svc: one } = build(exam, [REGULAR, EXAM]);
    expect(range.items[0]).toEqual(await one.resolve(SCHOOL, '2026-12-16', ctx));
  });
});
