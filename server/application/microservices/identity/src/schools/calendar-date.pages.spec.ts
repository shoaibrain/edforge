/**
 * #1479: GET calendar-dates reads every DynamoDB page of the window, well past
 * the old 5 × 400-row cap, on both the academic-year and the school-prefix path.
 */
import { CalendarDateService } from './calendar-date.service';
import type { RequestContext, GlobalRole } from '../common/entities/base.entity';

const context: RequestContext = {
  userId: 'admin-user',
  tenantId: 'tenant-1',
  email: 'admin@test.com',
  globalRole: 'TenantAdmin' as GlobalRole,
  jwtToken: 'jwt',
};

const PAGES = 7;
const row = (i: number) => ({
  entityType: 'CALENDARDATE',
  tenantId: 'tenant-1',
  schoolId: 'school-1',
  date: `2026-05-${String(i + 1).padStart(2, '0')}`,
  calendarEvents: [],
  isInstructionalDay: true,
  isHoliday: false,
});
const key = (i: number) => Buffer.from(JSON.stringify({ page: i })).toString('base64');
const pagedReads = () => {
  let i = 0;
  return jest.fn().mockImplementation(async () => {
    const page = i++;
    const last = page === PAGES - 1;
    return { items: [row(page)], hasMore: !last, lastEvaluatedKey: last ? undefined : key(page) };
  });
};

describe('CalendarDateService.listCalendarDates pages (#1479)', () => {
  const build = (db: Record<string, unknown>) =>
    new CalendarDateService(
      { getClient: jest.fn().mockResolvedValue({}), ...db } as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
    );

  it('reads every page of an academic year, not only the first five', async () => {
    const queryGSI = pagedReads();
    const result = await build({ queryGSI }).listCalendarDates('school-1', { academicYearId: 'y-1', limit: 400 }, context);
    expect(queryGSI).toHaveBeenCalledTimes(PAGES);
    expect(queryGSI.mock.calls[PAGES - 1][9]).toEqual({ page: PAGES - 2 });
    expect(result.items).toHaveLength(PAGES);
    expect(result.hasMore).toBe(false);
  });

  it('reads every page of the school prefix when no year is given', async () => {
    const query = pagedReads();
    const result = await build({ query }).listCalendarDates('school-1', { limit: 400 }, context);
    expect(query).toHaveBeenCalledTimes(PAGES);
    expect(result.items.map((d) => d.date)).toEqual(Array.from({ length: PAGES }, (_, i) => row(i).date));
  });
});
