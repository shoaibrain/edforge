import { assertAttendanceDate, clearAttendanceDateCache, identityAttendanceDateReads, type AttendanceDateReads } from './attendance-date';

// 2026-12-13 08:00 in Asia/Kathmandu is 2026-12-13T02:15Z.
const NOW = new Date('2026-12-13T02:15:00Z');
const SUN_FRI = [0, 1, 2, 3, 4, 5];

function reads(over: Partial<{ tz: string | null; row: any; week: number[] | null | undefined; spans: any }> = {}): AttendanceDateReads {
  return {
    timeZone: async () => ('tz' in over ? over.tz! : 'Asia/Kathmandu'),
    calendarDate: async () => ('row' in over ? over.row : null),
    schoolWeek: async () => ('week' in over ? over.week! : SUN_FRI),
    yearSpans: async () => ('spans' in over ? over.spans : [{ startDate: '2026-04-14', endDate: '2027-04-13' }]),
  };
}

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e: any) {
    return e.getResponse().errorCode + (e.getResponse().details?.reason ? `:${e.getResponse().details.reason}` : '');
  }
};

describe('assertAttendanceDate (validation F-03)', () => {
  it('allows an ordinary school day of the year', async () => {
    expect(await codeOf(assertAttendanceDate('2026-12-11', reads(), NOW))).toBe('ok');
  });

  it("refuses a future date by the tenant's own day", async () => {
    expect(await codeOf(assertAttendanceDate('2026-12-14', reads(), NOW))).toBe('ATTENDANCE_DATE_IN_FUTURE');
    expect(await codeOf(assertAttendanceDate('2026-12-13', reads(), NOW))).toBe('ok');
  });

  it('refuses a date before the year starts', async () => {
    expect(await codeOf(assertAttendanceDate('2026-04-10', reads(), NOW))).toBe('ATTENDANCE_DATE_OUTSIDE_YEAR');
  });

  it('refuses a Saturday of a Sun–Fri week when the calendar has no row for it', async () => {
    expect(await codeOf(assertAttendanceDate('2026-12-12', reads(), NOW))).toBe('DATE_NOT_INSTRUCTIONAL:weekend');
    expect(await codeOf(assertAttendanceDate('2026-12-06', reads(), NOW))).toBe('ok');
  });

  it("a calendar row wins over the week: a holiday is refused and a make-up Saturday is allowed", async () => {
    const holiday = { date: '2026-12-10', isInstructionalDay: false, isHoliday: true, isWeekend: false, calendarEvents: [{ eventType: 'holiday', description: 'Holiday' }] };
    expect(await codeOf(assertAttendanceDate('2026-12-10', reads({ row: holiday }), NOW))).toBe('DATE_NOT_INSTRUCTIONAL:holiday');
    const makeUp = { date: '2026-12-12', isInstructionalDay: true, isHoliday: false, isWeekend: true, calendarEvents: [] };
    expect(await codeOf(assertAttendanceDate('2026-12-12', reads({ row: makeUp }), NOW))).toBe('ok');
  });

  it('an unreadable calendar, week or year leaves only that check open', async () => {
    expect(await codeOf(assertAttendanceDate('2026-12-12', reads({ row: undefined }), NOW))).toBe('ok');
    expect(await codeOf(assertAttendanceDate('2026-12-12', reads({ week: null }), NOW))).toBe('ok');
    expect(await codeOf(assertAttendanceDate('2026-04-10', reads({ spans: null }), NOW))).toBe('ok');
    expect(await codeOf(assertAttendanceDate('2026-12-14', reads({ spans: null, row: undefined, week: null }), NOW))).toBe('ATTENDANCE_DATE_IN_FUTURE');
  });

  it('#1667 failClosed: a failed calendar, week or year read refuses; a day with no calendar row (sparse) still follows the week', async () => {
    const closed = { failClosed: true };
    const status = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => `${e.getStatus()}:${e.getResponse().code}`);
    expect(await status(assertAttendanceDate('2026-12-11', reads({ row: undefined }), NOW, closed))).toBe('503:ATTENDANCE_CALENDAR_UNAVAILABLE');
    expect(await status(assertAttendanceDate('2026-12-11', reads({ week: undefined }), NOW, closed))).toBe('503:ATTENDANCE_CALENDAR_UNAVAILABLE');
    expect(await status(assertAttendanceDate('2026-12-11', reads({ spans: undefined }), NOW, closed))).toBe('503:ATTENDANCE_CALENDAR_UNAVAILABLE');
    expect(await assertAttendanceDate('2026-12-11', reads(), NOW, closed)).toEqual(SUN_FRI);
    expect(await status(assertAttendanceDate('2026-12-12', reads(), NOW, closed))).toBe('400:DATE_NOT_INSTRUCTIONAL');
  });
});

describe('identityAttendanceDateReads', () => {
  beforeEach(() => clearAttendanceDateCache());
  const ctx = { tenantId: 't1', userId: 'u', jwtToken: 'j' };

  it('maps identity answers and caches them per school', async () => {
    const identity = {
      getTenantTimezone: jest.fn().mockResolvedValue('Asia/Kathmandu'),
      getCalendarDate: jest.fn().mockResolvedValue(null),
      getSchoolConfiguration: jest.fn().mockResolvedValue({ schoolDays: [0, 1, 2, 3, 4, 5, 9] }),
      getAcademicYears: jest.fn().mockResolvedValue([{ startDate: '2026-04-14', endDate: '2027-04-13' }]),
    };
    const r = identityAttendanceDateReads(identity, 's1', '2026-12-12', ctx, jest.fn());
    expect(await r.schoolWeek()).toEqual(SUN_FRI);
    await r.schoolWeek();
    expect(identity.getSchoolConfiguration).toHaveBeenCalledTimes(1);
    expect(await r.calendarDate()).toBeNull();
  });

  it('turns a failed read into "unknown" and reports it', async () => {
    const failed = jest.fn();
    const identity = {
      getTenantTimezone: jest.fn().mockResolvedValue(null),
      getCalendarDate: jest.fn().mockRejectedValue(new Error('503')),
      getSchoolConfiguration: jest.fn().mockRejectedValue(new Error('503')),
      getAcademicYears: jest.fn().mockRejectedValue(new Error('503')),
    };
    const r = identityAttendanceDateReads(identity, 's1', '2026-12-12', ctx, failed);
    expect(await r.calendarDate()).toBeUndefined();
    expect(await r.schoolWeek()).toBeUndefined();
    expect(await r.yearSpans()).toBeUndefined();
    expect(failed).toHaveBeenCalledTimes(3);
  });
});
