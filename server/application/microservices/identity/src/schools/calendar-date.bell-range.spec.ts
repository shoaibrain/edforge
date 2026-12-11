/**
 * #1638 B6 — a bell on a date range (the exam week's bell), and clearing it:
 * `POST /schools/:id/calendar-dates/bulk-update` with `from`/`to`, and
 * `bellScheduleId: null`.
 */
import { NotFoundException } from '@nestjs/common';
import { bulkCalendarDates, bulkUpdateCalendarDatesSchema, updateCalendarDateSchema } from '@aibrains/shared-types';
import { CalendarDateService } from './calendar-date.service';
import type { RequestContext } from '../common/entities/base.entity';

const SCHOOL = 'school-1';
const BELL = '11111111-1111-4111-8111-111111111111';
const ctx: RequestContext = { tenantId: 't', userId: 'u', email: 'a@b.c', globalRole: 'TenantAdmin', jwtToken: 'j' };

const row = (date: string) => ({ tenantId: 't', entityKey: `SCHOOL#${SCHOOL}#DATE#${date}`, entityType: 'CALENDARDATE', schoolId: SCHOOL, date, calendarEvents: [], isInstructionalDay: true, isHoliday: false, isWeekend: false });

function build(opts: { bell?: Record<string, unknown> | null; missing?: string[]; failing?: string[] } = {}) {
  const getItem = jest.fn(async (_c: unknown, _t: string, key: string) => {
    if (key.includes('#BELL#')) return opts.bell === undefined ? { bellScheduleId: BELL, bellScheduleName: 'Exam Day', isActive: true } : opts.bell;
    const date = key.slice(key.lastIndexOf('#') + 1);
    return opts.missing?.includes(date) ? undefined : row(date);
  });
  const updateItem = jest.fn(async (_c: unknown, _t: string, key: string) => {
    const date = key.slice(key.lastIndexOf('#') + 1);
    if (opts.failing?.includes(date)) throw new Error('ProvisionedThroughputExceededException');
    return row(date);
  });
  const ddb = { getClient: jest.fn().mockResolvedValue({}), getItem, updateItem };
  const audit = { emit: jest.fn().mockResolvedValue(undefined) };
  return { svc: new CalendarDateService(ddb as never, {} as never, {} as never, {} as never, audit as never), getItem, updateItem, audit };
}

describe('bulkUpdateCalendarDatesSchema (#1638 B6)', () => {
  const updates = { bellScheduleId: BELL };
  it('takes a list or a range, never both or neither', () => {
    expect(bulkUpdateCalendarDatesSchema.safeParse({ dates: ['2026-12-14'], updates }).success).toBe(true);
    expect(bulkUpdateCalendarDatesSchema.safeParse({ from: '2026-12-14', to: '2026-12-18', updates }).success).toBe(true);
    expect(bulkUpdateCalendarDatesSchema.safeParse({ dates: ['2026-12-14'], from: '2026-12-14', to: '2026-12-18', updates }).success).toBe(false);
    expect(bulkUpdateCalendarDatesSchema.safeParse({ updates }).success).toBe(false);
    expect(bulkUpdateCalendarDatesSchema.safeParse({ from: '2026-12-14', updates }).success).toBe(false);
  });
  it('refuses a backwards range and one over 100 days', () => {
    expect(bulkUpdateCalendarDatesSchema.safeParse({ from: '2026-12-18', to: '2026-12-14', updates }).success).toBe(false);
    expect(bulkUpdateCalendarDatesSchema.safeParse({ from: '2026-01-01', to: '2026-04-10', updates }).success).toBe(true);
    expect(bulkUpdateCalendarDatesSchema.safeParse({ from: '2026-01-01', to: '2026-04-11', updates }).success).toBe(false);
  });
  it('takes null to clear a date\'s bell, on one date or many', () => {
    expect(updateCalendarDateSchema.parse({ bellScheduleId: null }).bellScheduleId).toBeNull();
    expect(bulkUpdateCalendarDatesSchema.safeParse({ from: '2026-12-14', to: '2026-12-18', updates: { bellScheduleId: null } }).success).toBe(true);
  });
  it('expands a range with both days included, and de-duplicates a list', () => {
    expect(bulkCalendarDates({ from: '2026-12-30', to: '2027-01-02' })).toEqual(['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);
    expect(bulkCalendarDates({ dates: ['2026-12-14', '2026-12-14'] })).toEqual(['2026-12-14']);
  });
});

describe('CalendarDateService.bulkUpdateCalendarDates — bell by date range (#1638 B6)', () => {
  it('writes the bell and its name on every day of the range, reading the bell once', async () => {
    const { svc, getItem, updateItem } = build();
    const r = await svc.bulkUpdateCalendarDates(SCHOOL, { from: '2026-12-14', to: '2026-12-16', updates: { bellScheduleId: BELL } }, ctx);
    expect(r).toEqual({ updated: 3, skipped: 0 });
    expect(getItem.mock.calls.filter((c) => (c[2] as string).includes('#BELL#'))).toHaveLength(1);
    const call = updateItem.mock.calls[0] as unknown[];
    expect(call[3]).toContain('bellScheduleId = :bellScheduleId');
    expect(call[4]).toMatchObject({ ':bellScheduleId': BELL, ':bellScheduleName': 'Exam Day' });
  });

  it('counts a day whose write fails as skipped too, and audits the range', async () => {
    const { svc, audit } = build({ failing: ['2026-12-15'] });
    expect(await svc.bulkUpdateCalendarDates(SCHOOL, { from: '2026-12-14', to: '2026-12-16', updates: { bellScheduleId: BELL } }, ctx)).toEqual({ updated: 2, skipped: 1 });
    expect(audit.emit.mock.calls[0][1].changes).toEqual(expect.arrayContaining([
      { field: 'from', oldValue: null, newValue: '2026-12-14' },
      { field: 'to', oldValue: null, newValue: '2026-12-16' },
    ]));
  });

  it('counts a day with no calendar row as skipped', async () => {
    const { svc } = build({ missing: ['2026-12-15'] });
    expect(await svc.bulkUpdateCalendarDates(SCHOOL, { from: '2026-12-14', to: '2026-12-16', updates: { bellScheduleId: BELL } }, ctx)).toEqual({ updated: 2, skipped: 1 });
  });

  it('refuses an unknown or inactive bell before writing anything', async () => {
    for (const bell of [null, { bellScheduleId: BELL, bellScheduleName: 'x', isActive: false }]) {
      const { svc, updateItem } = build({ bell });
      const err = await svc.bulkUpdateCalendarDates(SCHOOL, { dates: ['2026-12-14'], updates: { bellScheduleId: BELL } }, ctx).catch((e) => e);
      expect(err).toBeInstanceOf(NotFoundException);
      expect(err.getResponse()).toMatchObject({ code: 'BELL_SCHEDULE_NOT_FOUND' });
      expect(updateItem).not.toHaveBeenCalled();
    }
  });

  it('null removes the date\'s bell and its name', async () => {
    const { svc, updateItem } = build();
    await svc.bulkUpdateCalendarDates(SCHOOL, { from: '2026-12-14', to: '2026-12-14', updates: { bellScheduleId: null } }, ctx);
    expect((updateItem.mock.calls[0] as unknown[])[3]).toMatch(/REMOVE bellScheduleId, bellScheduleName$/);
  });

  it('a single PATCH checks the bell too', async () => {
    const { svc } = build({ bell: null });
    await expect(svc.updateCalendarDate(SCHOOL, '2026-12-14', { bellScheduleId: BELL }, ctx)).rejects.toBeInstanceOf(NotFoundException);
  });
});
