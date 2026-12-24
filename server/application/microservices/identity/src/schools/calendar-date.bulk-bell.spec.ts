/**
 * #2574 follow-up — bulk create of calendar dates and update of one date check
 * the bell schedule as single create does, and store the schedule's own name.
 */
import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { CreateCalendarDateDto } from '@aibrains/shared-types';
import { CalendarDateService } from './calendar-date.service';
import type { RequestContext } from '../common/entities/base.entity';

const SCHOOL = 'school-1';
const YEAR = 'year-1';
const BELL = '11111111-1111-4111-8111-111111111111';
const BELL_2 = '22222222-2222-4222-8222-222222222222';
const GONE = '99999999-9999-4999-8999-999999999999';
const ctx: RequestContext = { tenantId: 't', userId: 'u', email: 'a@b.c', globalRole: 'TenantAdmin', jwtToken: 'j' };

const BELLS: Record<string, Record<string, unknown>> = {
  [BELL]: { bellScheduleId: BELL, bellScheduleName: 'Exam Day', isActive: true },
  [BELL_2]: { bellScheduleId: BELL_2, bellScheduleName: 'Short Day', isActive: true },
};

const dto = (date: string, extra: Partial<CreateCalendarDateDto> = {}): CreateCalendarDateDto => ({
  date,
  calendarEvents: [{ eventType: 'instructional_day', isAllDay: true }],
  isInstructionalDay: true,
  isWeekend: false,
  ...extra,
} as CreateCalendarDateDto);

const row = (date: string, extra: Record<string, unknown> = {}) => ({
  tenantId: 't', entityKey: `SCHOOL#${SCHOOL}#DATE#${date}`, entityType: 'CALENDARDATE', schoolId: SCHOOL, date,
  calendarEvents: [], isInstructionalDay: true, isHoliday: false, isWeekend: false, ...extra,
});

function build(opts: { bells?: Record<string, Record<string, unknown>>; day?: Record<string, unknown> | null; outage?: Error } = {}) {
  const bells = opts.bells ?? BELLS;
  const getItem = jest.fn(async (_c: unknown, _t: string, key: string) => {
    if (key.includes('#BELL#')) {
      if (opts.outage) throw opts.outage;
      return bells[key.slice(key.lastIndexOf('#') + 1)] ?? null;
    }
    if (key.includes('#DATE#')) return opts.day === undefined ? row('2026-12-14') : opts.day;
    return { schoolDays: [0, 1, 2, 3, 4, 5] };
  });
  const putItem = jest.fn().mockResolvedValue(undefined);
  const updateItem = jest.fn().mockResolvedValue(row('2026-12-14'));
  const batchWriteItems = jest.fn().mockResolvedValue(undefined);
  const ddb = { getClient: jest.fn().mockResolvedValue({}), getItem, putItem, updateItem, batchWriteItems };
  const audit = { emit: jest.fn().mockResolvedValue(undefined) };
  const years = {
    getAcademicYear: jest.fn().mockResolvedValue({ yearId: YEAR }),
    listAcademicYears: jest.fn().mockResolvedValue({ items: [{ yearId: YEAR, startDate: '2026-04-14', endDate: '2027-04-13' }] }),
  };
  const svc = new CalendarDateService(ddb as never, years as never, {} as never, {} as never, audit as never);
  const bellReads = () => getItem.mock.calls.filter((c) => c[2].includes('#BELL#')).map((c) => c[2]);
  return { svc, getItem, putItem, updateItem, batchWriteItems, audit, bellReads };
}

const written = (batchWriteItems: jest.Mock) =>
  (batchWriteItems.mock.calls[0][1] as Array<{ PutRequest: { Item: Record<string, unknown> } }>).map((p) => p.PutRequest.Item);

describe('CalendarDateService.bulkCreateCalendarDates — bell schedule (#2574)', () => {
  it.each([
    ['unknown', BELLS],
    ['inactive', { ...BELLS, [GONE]: { bellScheduleId: GONE, bellScheduleName: 'Old', isActive: false } }],
  ])('refuses the whole request for one %s schedule and writes nothing', async (_label, bells) => {
    const { svc, batchWriteItems, audit } = build({ bells });
    const err = await svc.bulkCreateCalendarDates(SCHOOL, YEAR, [
      dto('2026-12-14', { bellScheduleId: BELL }),
      dto('2026-12-15'),
      dto('2026-12-16', { bellScheduleId: GONE }),
    ], ctx).catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundException);
    expect(err.getResponse()).toMatchObject({ code: 'BELL_SCHEDULE_NOT_FOUND' });
    expect(batchWriteItems).not.toHaveBeenCalled();
    expect(audit.emit).not.toHaveBeenCalled();
  });

  it('stores each schedule\'s own name, reading each schedule once', async () => {
    const { svc, batchWriteItems, bellReads } = build();
    const res = await svc.bulkCreateCalendarDates(SCHOOL, YEAR, [
      dto('2026-12-14', { bellScheduleId: BELL, bellScheduleName: 'Wrong name' }),
      dto('2026-12-15', { bellScheduleId: BELL_2 }),
      dto('2026-12-16', { bellScheduleId: BELL }),
      dto('2026-12-17', { bellScheduleName: 'Name without an id' }),
    ], ctx);
    expect(res).toEqual({ created: 4 });
    expect(written(batchWriteItems).map((i) => [i.bellScheduleId, i.bellScheduleName])).toEqual([
      [BELL, 'Exam Day'],
      [BELL_2, 'Short Day'],
      [BELL, 'Exam Day'],
      [undefined, undefined],
    ]);
    expect(bellReads()).toHaveLength(2);
  });

  it('reads no schedule when no date names one', async () => {
    const { svc, bellReads } = build();
    await svc.bulkCreateCalendarDates(SCHOOL, YEAR, [dto('2026-12-14')], ctx);
    expect(bellReads()).toHaveLength(0);
  });

  it('passes a failed lookup through and writes nothing', async () => {
    const outage = new ServiceUnavailableException('store unavailable');
    const { svc, batchWriteItems } = build({ outage });
    await expect(svc.bulkCreateCalendarDates(SCHOOL, YEAR, [dto('2026-12-14', { bellScheduleId: BELL })], ctx)).rejects.toBe(outage);
    expect(batchWriteItems).not.toHaveBeenCalled();
  });
});

describe('CalendarDateService.updateCalendarDate — bell schedule (#2574)', () => {
  const onBell = row('2026-12-14', { bellScheduleId: BELL, bellScheduleName: 'Exam Day' });

  it('stores the new schedule\'s own name, not the one sent', async () => {
    const { svc, updateItem } = build({ day: onBell });
    await svc.updateCalendarDate(SCHOOL, '2026-12-14', { bellScheduleId: BELL_2, bellScheduleName: 'Wrong name' }, ctx);
    expect(updateItem.mock.calls[0][4]).toMatchObject({ ':bellScheduleId': BELL_2, ':bellScheduleName': 'Short Day' });
  });

  it('does not check or rewrite a schedule id that has not changed', async () => {
    // the date's own schedule has since been switched off: other edits still save
    const { svc, updateItem, bellReads } = build({ day: onBell, bells: {} });
    await svc.updateCalendarDate(SCHOOL, '2026-12-14', { bellScheduleId: BELL, bellScheduleName: 'Wrong name', notes: 'n' }, ctx);
    expect(bellReads()).toHaveLength(0);
    expect(updateItem.mock.calls[0][3]).toContain('notes = :notes');
    expect(updateItem.mock.calls[0][3]).not.toContain('bellSchedule');
  });

  it('ignores a schedule name sent without an id', async () => {
    const { svc, updateItem } = build({ day: onBell });
    await svc.updateCalendarDate(SCHOOL, '2026-12-14', { bellScheduleName: 'Wrong name', notes: 'n' }, ctx);
    expect(updateItem.mock.calls[0][3]).not.toContain('bellSchedule');
  });

  it('writes nothing, not even the plain week day, for an unknown schedule on a day with no row', async () => {
    const { svc, putItem, updateItem, audit } = build({ day: null });
    const err = await svc.updateCalendarDate(SCHOOL, '2026-12-14', { bellScheduleId: GONE }, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundException);
    expect(err.getResponse()).toMatchObject({ code: 'BELL_SCHEDULE_NOT_FOUND' });
    expect(putItem).not.toHaveBeenCalled();
    expect(updateItem).not.toHaveBeenCalled();
    expect(audit.emit).not.toHaveBeenCalled();
  });

  it('passes a failed lookup through instead of reporting "not found"', async () => {
    const outage = new ServiceUnavailableException('store unavailable');
    const { svc, updateItem } = build({ outage });
    await expect(svc.updateCalendarDate(SCHOOL, '2026-12-14', { bellScheduleId: BELL }, ctx)).rejects.toBe(outage);
    expect(updateItem).not.toHaveBeenCalled();
  });

  it('bulk update also stores the schedule\'s own name', async () => {
    const { svc, updateItem } = build();
    await svc.bulkUpdateCalendarDates(SCHOOL, { dates: ['2026-12-14'], updates: { bellScheduleId: BELL, bellScheduleName: 'Wrong name' } }, ctx);
    expect(updateItem.mock.calls[0][4]).toMatchObject({ ':bellScheduleName': 'Exam Day' });
  });
});
