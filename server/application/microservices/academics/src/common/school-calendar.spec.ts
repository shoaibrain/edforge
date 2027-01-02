/**
 * ACAD-7.B01 (#1247.3, #1250.1; ADR-04) — the school calendar: BS months for
 * a Bikram Sambat archetype, Gregorian otherwise; a CalendarDate row decides a
 * day, else the school week; days outside the year are never instructional.
 * `GET /academics/attendance/school-calendar` keeps `attendance:view` over the
 * 14 personas.
 */
import { createAccessHarness, roleTable, SCHOOL } from '../../../../test/access-harness';
import { AttendanceController } from '../attendance/attendance.controller';
import { calendarMonthWindow, calendarMonthOf, classifyDays, dayName, monthsOf } from './school-calendar';
import { SchoolCalendarService } from './services/school-calendar.service';
import type { CalendarDateResponse } from './services/identity-client.service';

const row = (date: string, isInstructionalDay: boolean, extra: Partial<CalendarDateResponse> = {}): CalendarDateResponse => ({
  calendarDateId: date, schoolId: SCHOOL, date, isInstructionalDay, isHoliday: false, isWeekend: false, dayOfWeek: '', ...extra,
});
const YEAR = { yearId: 'ay-2083', startDate: '2026-04-14', endDate: '2027-04-13', isCurrent: true } as any;

describe('school-calendar maths', () => {
  it('Kartik 2083 is 2026-10-18 to 2026-11-16; November 2026 is a Gregorian month', () => {
    expect(calendarMonthWindow('2083-07', 'bikram_sambat')).toEqual({ startDate: '2026-10-18', endDate: '2026-11-16' });
    expect(calendarMonthWindow('2026-11', 'gregorian')).toEqual({ startDate: '2026-11-01', endDate: '2026-11-30' });
    expect(calendarMonthWindow('2026-12', 'gregorian')).toEqual({ startDate: '2026-12-01', endDate: '2026-12-31' });
    expect(calendarMonthOf('2026-11-17', 'bikram_sambat')).toBe('2083-08');
    expect(() => calendarMonthWindow('2083-13', 'bikram_sambat')).toThrow(RangeError);
    expect(() => calendarMonthWindow('2095-01', 'bikram_sambat')).toThrow(RangeError);
  });

  it('a row decides (holiday override on a school day, a make-up Saturday); else the week; outside the year never', () => {
    const rows = new Map([
      ['2026-11-10', row('2026-11-10', false, { isHoliday: true })],
      ['2026-11-14', row('2026-11-14', true)],
    ]);
    const days = classifyDays('2026-11-09', '2026-11-15', { system: 'bikram_sambat', schoolWeek: [0, 1, 2, 3, 4, 5], year: { startDate: '2026-04-14', endDate: '2026-11-13' }, rows });
    expect(days.map((d) => [d.date, d.isInstructionalDay, d.reason ?? null, d.source])).toEqual([
      ['2026-11-09', true, null, 'week'],
      ['2026-11-10', false, 'holiday', 'calendar'],
      ['2026-11-11', true, null, 'week'],
      ['2026-11-12', true, null, 'week'],
      ['2026-11-13', true, null, 'week'],
      ['2026-11-14', false, 'outside_year', 'calendar'],
      ['2026-11-15', false, 'outside_year', 'week'],
    ]);
    expect(days[0].calendarDate).toBe('2083-07-23');
    const weekend = classifyDays('2026-11-14', '2026-11-14', { system: 'gregorian', schoolWeek: [1, 2, 3, 4, 5], year: YEAR, rows: new Map() });
    expect(weekend[0]).toMatchObject({ isInstructionalDay: false, reason: 'weekend', calendarDate: '2026-11-14' });
  });

  it('names a day from its row: a closing event first, then any event, the sub-event, the block', () => {
    const ev = (eventType: string, description?: string) => ({ eventType, description });
    expect(dayName(row('d', false, { calendarEvents: [ev('school_program', 'Sports Day'), ev('holiday', 'Constitution Day')] }))).toBe('Constitution Day');
    expect(dayName(row('d', true, { calendarEvents: [ev('instructional_day'), ev('exam_window', ' First Terminal ')] }))).toBe('First Terminal');
    expect(dayName(row('d', false, { calendarEvents: [ev('break', '')], subEventName: 'Dashain Day 3', blockName: 'Dashain' }))).toBe('Dashain Day 3');
    expect(dayName(row('d', false, { calendarEvents: [ev('break')], blockName: 'Dashain' }))).toBe('Dashain');
    expect(dayName(row('d', true, { calendarEvents: [ev('instructional_day')] }))).toBeUndefined();
  });

  it('a classified day carries its row\'s name; a day without a row or a name has none', () => {
    const rows = new Map([
      ['2026-10-20', row('2026-10-20', false, { calendarEvents: [{ eventType: 'break', description: 'Dashain' }] })],
      ['2026-10-21', row('2026-10-21', true)],
    ]);
    const days = classifyDays('2026-10-19', '2026-10-21', { system: 'gregorian', schoolWeek: [1, 2, 3, 4, 5], year: YEAR, rows });
    expect(days.map((d) => d.name)).toEqual([undefined, 'Dashain', undefined]);
    expect('name' in days[0] || 'name' in days[2]).toBe(false);
  });

  it('months split a Gregorian range at the BS boundary with their own instructional days', () => {
    const days = classifyDays('2026-11-14', '2026-11-17', { system: 'bikram_sambat', schoolWeek: [0, 1, 2, 3, 4, 5], year: YEAR, rows: new Map() });
    expect(monthsOf(days, 'bikram_sambat')).toEqual([
      { calendarMonth: '2083-07', startDate: '2026-10-18', endDate: '2026-11-16', instructionalDays: 2 },
      { calendarMonth: '2083-08', startDate: '2026-11-17', endDate: expect.any(String), instructionalDays: 1 },
    ]);
  });
});

describe('SchoolCalendarService', () => {
  function make(opts: { archetype?: string; schoolDays?: number[]; rows?: CalendarDateResponse[]; hasMore?: boolean; year?: any; blocks?: jest.Mock } = {}) {
    const identity = {
      getAcademicYear: jest.fn().mockResolvedValue(opts.year === undefined ? YEAR : opts.year),
      getCurrentAcademicYear: jest.fn().mockResolvedValue(opts.year === undefined ? YEAR : opts.year),
      getSchoolConfiguration: jest.fn().mockResolvedValue(opts.schoolDays ? { schoolDays: opts.schoolDays } : null),
      listCalendarDates: jest.fn().mockResolvedValue({ items: opts.rows ?? [], hasMore: !!opts.hasMore }),
      listCalendarBlocks: opts.blocks ?? jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    };
    const reader = { getArchetype: jest.fn().mockResolvedValue(opts.archetype) };
    return { svc: new SchoolCalendarService(identity as any, reader as any), identity };
  }
  const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as any;

  it('a PABSON school reads its BS month, with its configured week and a holiday row', async () => {
    const { svc, identity } = make({ archetype: 'PABSON', schoolDays: [0, 1, 2, 3, 4, 5], rows: [row('2026-10-21', false, { isHoliday: true })] });
    const out = await svc.range(SCHOOL, { academicYearId: 'ay-2083', calendarMonth: '2083-07' }, ctx);
    expect(out).toMatchObject({ calendarSystem: 'bikram_sambat', startDate: '2026-10-18', endDate: '2026-11-16', calendarMonth: '2083-07', schoolWeek: [0, 1, 2, 3, 4, 5] });
    expect(out.days).toHaveLength(30);
    expect(out.instructionalDays).toBe(30 - 4 - 1); // four Saturdays and the holiday
    expect(out.months).toEqual([{ calendarMonth: '2083-07', startDate: '2026-10-18', endDate: '2026-11-16', instructionalDays: out.instructionalDays }]);
    expect(identity.listCalendarDates).toHaveBeenCalledWith(SCHOOL, { academicYearId: 'ay-2083', startDate: '2026-10-18', endDate: '2026-11-16', limit: 400 }, expect.anything());
  });

  it('GENERIC is Gregorian with its archetype week when the school has none; the default range is the year, read in one window', async () => {
    const { svc, identity } = make({ archetype: 'GENERIC' });
    const out = await svc.range(SCHOOL, {}, ctx);
    expect(out.calendarSystem).toBe('gregorian');
    expect(out.schoolWeek).toEqual([1, 2, 3, 4, 5]);
    expect([out.startDate, out.endDate, out.days.length]).toEqual(['2026-04-14', '2027-04-13', 365]);
    expect(out.months).toHaveLength(13);
    expect(identity.getCurrentAcademicYear).toHaveBeenCalled();
    expect(identity.listCalendarDates).toHaveBeenCalledTimes(1);
  });

  it('refuses an incomplete calendar read, a bad month, a bad range and a missing year', async () => {
    await expect(make({ hasMore: true }).svc.range(SCHOOL, { calendarMonth: '2026-11' }, ctx)).rejects.toMatchObject({ status: 503, response: { code: 'SCHOOL_CALENDAR_INCOMPLETE' } });
    await expect(make({ archetype: 'PABSON' }).svc.range(SCHOOL, { calendarMonth: '2083-13' }, ctx)).rejects.toMatchObject({ status: 400, response: { code: 'INVALID_CALENDAR_MONTH' } });
    await expect(make().svc.range(SCHOOL, { from: '2026-11-10', to: '2026-11-01' }, ctx)).rejects.toMatchObject({ status: 400, response: { code: 'INVALID_DATE_RANGE' } });
    await expect(make({ year: null }).svc.range(SCHOOL, {}, ctx)).rejects.toMatchObject({ status: 404, response: { code: 'NO_CURRENT_AY' } });
    await expect(make({ year: null }).svc.range(SCHOOL, { academicYearId: 'x' }, ctx)).rejects.toMatchObject({ status: 404, response: { code: 'ACADEMIC_YEAR_NOT_FOUND' } });
  });

  it('#1716: an AD month sent to a Bikram Sambat school is 400 CALENDAR_MONTH_OUTSIDE_YEAR, not a 1970 range', async () => {
    await expect(make({ archetype: 'PABSON' }).svc.range(SCHOOL, { calendarMonth: '2026-12' }, ctx))
      .rejects.toMatchObject({ status: 400, response: { code: 'CALENDAR_MONTH_OUTSIDE_YEAR', meta: { calendarMonth: '2026-12', calendarSystem: 'bikram_sambat' } } });
    await expect(make().svc.range(SCHOOL, { calendarMonth: '2030-01' }, ctx))
      .rejects.toMatchObject({ status: 400, response: { code: 'CALENDAR_MONTH_OUTSIDE_YEAR' } });
  });

  describe('include blocks', () => {
    const dashain = { blockId: 'blk-1', blockName: 'Dashain', blockDescriptor: 'religious_festival', startDate: '2026-10-20', endDate: '2026-10-28', childEventType: 'break', childDateCount: 9, source: { kind: 'x' } };
    const exams = { blockId: 'blk-2', blockName: 'Terminal exams', blockDescriptor: 'exam_block', startDate: '2026-11-01', endDate: '2026-11-05' };

    it('adds the blocks overlapping the resolved range, read for the year, in the same response as the days', async () => {
      const blocks = jest.fn().mockResolvedValue({ items: [dashain, exams], hasMore: false });
      const { svc } = make({ archetype: 'PABSON', blocks });
      const out = await svc.range(SCHOOL, { academicYearId: 'ay-2083', calendarMonth: '2083-07', includeBlocks: true }, ctx);
      expect(blocks).toHaveBeenCalledWith(SCHOOL, { academicYearId: 'ay-2083', from: '2026-10-18', to: '2026-11-16' }, expect.objectContaining({ tenantId: 't' }));
      expect(out.days).toHaveLength(30);
      expect(out.blocks).toEqual([
        { blockId: 'blk-1', blockName: 'Dashain', blockDescriptor: 'religious_festival', startDate: '2026-10-20', endDate: '2026-10-28', childEventType: 'break', childDateCount: 9 },
        { blockId: 'blk-2', blockName: 'Terminal exams', blockDescriptor: 'exam_block', startDate: '2026-11-01', endDate: '2026-11-05' },
      ]);
    });

    it('reads no blocks and adds no key without the include', async () => {
      const blocks = jest.fn();
      const out = await make({ blocks }).svc.range(SCHOOL, { from: '2026-10-19', to: '2026-10-21' }, ctx);
      expect(blocks).not.toHaveBeenCalled();
      expect('blocks' in out).toBe(false);
    });

    it('refuses with 503 when the blocks cannot be read in full or at all, never an empty list', async () => {
      const partial = make({ blocks: jest.fn().mockResolvedValue({ items: [dashain], hasMore: true }) });
      await expect(partial.svc.range(SCHOOL, { calendarMonth: '2026-10', includeBlocks: true }, ctx))
        .rejects.toMatchObject({ status: 503, response: { code: 'SCHOOL_CALENDAR_INCOMPLETE', meta: { part: 'blocks' } } });
      const down = make({ blocks: jest.fn().mockRejectedValue(new Error('identity unavailable')) });
      await expect(down.svc.range(SCHOOL, { calendarMonth: '2026-10', includeBlocks: true }, ctx))
        .rejects.toMatchObject({ status: 503, response: { code: 'SCHOOL_CALENDAR_INCOMPLETE' } });
    });
  });
});

describe('GET /academics/attendance/school-calendar include', () => {
  const tenant = { tenantId: 't', userId: 'u', jwtToken: 'j' } as never;
  const req = { headers: {} } as never;
  const make = () => {
    const calendar = { range: jest.fn().mockResolvedValue({ days: [] }) };
    return { calendar, controller: new AttendanceController({} as never, {} as never, calendar as never, {} as never, {} as never) };
  };

  it('include=blocks asks the calendar for blocks; no include asks for none', async () => {
    const { calendar, controller } = make();
    await controller.getSchoolCalendar(SCHOOL, undefined, '2083-07', undefined, undefined, tenant, req, ' blocks ,');
    await controller.getSchoolCalendar(SCHOOL, undefined, '2083-07', undefined, undefined, tenant, req);
    expect(calendar.range.mock.calls.map((c) => c[1].includeBlocks)).toEqual([true, false]);
  });

  it('refuses any other include value', async () => {
    const { calendar, controller } = make();
    for (const include of ['days', 'blocks,days', 'BLOCKS']) {
      await expect(controller.getSchoolCalendar(SCHOOL, undefined, '2083-07', undefined, undefined, tenant, req, include))
        .rejects.toMatchObject({ status: 400, response: { code: 'SCHOOL_CALENDAR_INCLUDE_INVALID' } });
    }
    expect(calendar.range).not.toHaveBeenCalled();
  });
});

describe('GET /academics/attendance/school-calendar role table', () => {
  afterEach(() => jest.restoreAllMocks());

  it('uses calendar:view (BE-PERM-0) so every school role including Accountant and Nurse can read, while policy stays attendance:view', async () => {
    const run = (route: 'school-calendar' | 'policy') => {
      const h = createAccessHarness({ service: 'academics' });
      const calendar = { range: jest.fn().mockResolvedValue({ days: [] }) };
      const resolver = { resolveEffectivePolicy: jest.fn().mockResolvedValue({}) };
      const controller = new AttendanceController({} as never, resolver as never, calendar as never, {} as never, {} as never);
      return route === 'school-calendar'
        ? roleTable(h, { controller: AttendanceController, handler: AttendanceController.prototype.getSchoolCalendar, query: { schoolId: SCHOOL } },
          (tenant, req) => controller.getSchoolCalendar(SCHOOL, undefined, '2083-07', undefined, undefined, tenant as never, req))
        : roleTable(h, { controller: AttendanceController, handler: AttendanceController.prototype.getAttendancePolicy, query: { schoolId: SCHOOL } },
          (tenant, req) => controller.getAttendancePolicy(SCHOOL, tenant as never, req));
    };
    const calendarTable = await run('school-calendar');
    const policyTable = await run('policy');
    expect(calendarTable.TenantAdmin).toBe('allow');
    expect(calendarTable.Principal).toBe('allow');
    expect(calendarTable.VicePrincipal).toBe('allow');
    expect(calendarTable.Teacher).toBe('allow');
    expect(calendarTable.Accountant).toBe('allow');
    expect(calendarTable.Nurse).toBe('allow');
    expect(calendarTable.Parent).toBe('allow');
    expect(calendarTable.Student).toBe('allow');
    expect(calendarTable.OtherSchoolRole).toBe(403);
    expect(policyTable.Accountant).toBe(403);
  });
});

describe('attendance overview day status (#1247.3)', () => {
  const { AttendanceService } = jest.requireActual('../attendance/attendance.service');
  const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j' } as any;
  const svc = (range: jest.Mock) => new AttendanceService({} as any, {} as any, {} as any, {} as any, undefined, { range } as any);

  it('is the calendar\'s status of the date, reason included', async () => {
    const range = jest.fn().mockResolvedValue({ days: [{ date: '2026-11-10', isInstructionalDay: false, reason: 'holiday' }] });
    await expect(svc(range).dayStatus(SCHOOL, 'ay', '2026-11-10', ctx)).resolves.toEqual({ isInstructionalDay: false, reason: 'holiday' });
    expect(range).toHaveBeenCalledWith(SCHOOL, { academicYearId: 'ay', from: '2026-11-10', to: '2026-11-10' }, ctx);
  });

  it('is absent (unknown, not instructional) when the calendar cannot be read', async () => {
    await expect(svc(jest.fn().mockRejectedValue(new Error('down'))).dayStatus(SCHOOL, 'ay', '2026-11-10', ctx)).resolves.toEqual({});
  });
});
