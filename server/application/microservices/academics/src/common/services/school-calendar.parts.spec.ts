/** The calendar's extra parts: only when asked, each under its own read's rights, never empty for a failed read. */
import { describe, expect, it, jest } from '@jest/globals';
import { SchoolCalendarService, type SchoolCalendarQuery } from './school-calendar.service';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'j', role: 'User' } as any;
const date = { date: '2027-01-04', calendarEvents: [] };
const leaveRow = { leaveId: 'l1', staffName: 'A' };
const term = { termId: 't1', name: 'Winter' };
const parts = { includeCalendarDates: true, includeApprovedLeave: true, includeGradingPeriods: true, partsFrom: '2027-01-01', partsTo: '2027-01-31' };

function setup(role = 'Principal', over: Record<string, unknown> = {}) {
  const identity = {
    getUserRole: jest.fn(async () => ({ role })),
    readCalendarDates: jest.fn(async () => ({ items: [date], hasMore: false })),
    readApprovedSchoolLeave: jest.fn(async () => ({ items: [leaveRow], truncated: false })),
    readGradingPeriods: jest.fn(async () => ({ items: [term], hasMore: false })),
    ...over,
  };
  const svc: any = new SchoolCalendarService(identity as any, {} as any);
  jest.spyOn(svc, 'academicYear').mockResolvedValue({ yearId: 'y', startDate: '2026-04-01', endDate: '2027-03-31' } as never);
  jest.spyOn(svc, 'calendarSystem').mockResolvedValue('gregorian' as never);
  jest.spyOn(svc, 'schoolWeek').mockResolvedValue([1, 2, 3, 4, 5] as never);
  jest.spyOn(svc, 'days').mockResolvedValue([] as never);
  const read = (query: SchoolCalendarQuery) => svc.range('s', query, ctx) as Promise<Record<string, unknown>>;
  return { identity, read };
}

const fail = async () => { throw new Error('down'); };

describe('school calendar parts', () => {
  it('reads and returns nothing extra unless asked', async () => {
    const { identity, read } = setup();
    const out = await read({});
    expect(out).not.toHaveProperty('calendarDates');
    expect(out).not.toHaveProperty('approvedLeave');
    expect(out).not.toHaveProperty('gradingPeriods');
    expect(identity.readCalendarDates).not.toHaveBeenCalled();
    expect(identity.readApprovedSchoolLeave).not.toHaveBeenCalled();
    expect(identity.readGradingPeriods).not.toHaveBeenCalled();
  });

  it('carries each asked part, over its own dates and the reply\'s year', async () => {
    const { identity, read } = setup();
    expect(await read(parts)).toMatchObject({ calendarDates: [date], approvedLeave: [leaveRow], gradingPeriods: [term] });
    expect(identity.readCalendarDates).toHaveBeenCalledWith('s', { from: '2027-01-01', to: '2027-01-31', limit: 400 }, expect.anything());
    expect(identity.readGradingPeriods).toHaveBeenCalledWith('s', 'y', expect.anything());
  });

  it.each(['Teacher', 'Staff', 'Parent'])('leaves approved leave out for %s, without reading it', async (role) => {
    const { identity, read } = setup(role);
    expect(await read(parts)).not.toHaveProperty('approvedLeave');
    expect(identity.readApprovedSchoolLeave).not.toHaveBeenCalled();
  });

  it('says a part failed rather than sending it empty', async () => {
    const { read } = setup('Principal', { readCalendarDates: fail, readApprovedSchoolLeave: fail, readGradingPeriods: fail });
    expect(await read(parts)).toMatchObject({ calendarDates: null, approvedLeave: null, gradingPeriods: null });
  });

  it('counts a part that is not whole as failed', async () => {
    const { read } = setup('Principal', {
      readCalendarDates: async () => ({ items: [date], hasMore: true }),
      readApprovedSchoolLeave: async () => ({ items: [leaveRow], truncated: true }),
      readGradingPeriods: async () => ({ items: [term], hasMore: true }),
    });
    expect(await read(parts)).toMatchObject({ calendarDates: null, approvedLeave: null, gradingPeriods: null });
  });

  it('says approved leave failed when the role cannot be read', async () => {
    const { read } = setup('Principal', { getUserRole: fail });
    expect(await read(parts)).toMatchObject({ approvedLeave: null });
  });

  it.each([
    [undefined, '2027-01-31'],
    ['2027-02-01', '2027-01-01'],
    ['2027-01-01', '2027-04-04'],
  ])('refuses parts dates %s to %s', async (partsFrom, partsTo) => {
    await expect(setup().read({ includeCalendarDates: true, partsFrom, partsTo })).rejects.toMatchObject({ response: { code: 'INVALID_DATE_RANGE' } });
  });

  it('allows 93 days, and needs no dates for grading periods alone', async () => {
    await expect(setup().read({ includeCalendarDates: true, partsFrom: '2027-01-01', partsTo: '2027-04-03' })).resolves.toBeDefined();
    await expect(setup().read({ includeGradingPeriods: true })).resolves.toMatchObject({ gradingPeriods: [term] });
  });
});
