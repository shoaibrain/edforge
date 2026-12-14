/**
 * #1793 — calendar stats count days passed from the school's today, not the
 * UTC date. Pinned at 2026-12-14T19:00Z = 00:45 on 15 Dec in Kathmandu.
 */
import { CalendarDateService } from './calendar-date.service';

describe('calendar stats use the school today (#1793)', () => {
  beforeAll(() => { jest.useFakeTimers().setSystemTime(new Date('2026-12-14T19:00:00Z')); });
  afterAll(() => { jest.useRealTimers(); });

  function build(timeZone?: string) {
    const dates = ['2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16'].map((date) => ({ date, isInstructionalDay: true }));
    const dynamo = {
      getClient: jest.fn().mockResolvedValue({}),
      getItem: jest.fn().mockResolvedValue(timeZone ? { regional: { defaultTimezone: timeZone } } : null),
    };
    const years = { getAcademicYear: jest.fn().mockResolvedValue({ yearId: 'ay', name: '2083' }) };
    const svc = new CalendarDateService(dynamo as never, years as never, {} as never, {} as never, {} as never);
    jest.spyOn(svc, 'listCalendarDates').mockResolvedValue({ items: dates } as never);
    return svc;
  }
  const ctx = { tenantId: 't', jwtToken: 'j' } as never;

  it('in Kathmandu after midnight, 15 Dec has passed', async () => {
    const stats = await build('Asia/Kathmandu').getCalendarStats('sch', 'ay', ctx);
    expect(stats).toMatchObject({ daysPassed: 3, daysRemaining: 1 });
  });

  it('without a timezone it falls back to the UTC day', async () => {
    const stats = await build().getCalendarStats('sch', 'ay', ctx);
    expect(stats).toMatchObject({ daysPassed: 2, daysRemaining: 2 });
  });
});
