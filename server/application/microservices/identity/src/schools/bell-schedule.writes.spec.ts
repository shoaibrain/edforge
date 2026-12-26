/**
 * R4B-11 / #1627 items 3, 8, 9, 11 — bell schedule list (effectiveOn, every
 * page), update validation parity with create, delete referential checks,
 * and audit rows that name fields without values.
 */
import { BadRequestException, ConflictException } from '@nestjs/common';
import { createBellScheduleSchema, updateBellScheduleSchema } from '@aibrains/shared-types';
import { BellScheduleService, instructionalCount } from './bell-schedule.service';
import { pickEffectiveDefault } from './bell-resolution';
import type { BellSchedule } from '../common/entities/bell-schedule.entity';
import type { RequestContext } from '../common/entities/base.entity';

const SCHOOL = 'school-1';
const ctx: RequestContext = { tenantId: 't', userId: 'u', email: 'a@b.c', globalRole: 'TenantAdmin', jwtToken: 'j' };
const HOURS = { startTime: '10:00', endTime: '16:00', schoolDays: [0, 1, 2, 3, 4, 5], periodDuration: 45 };

const p = (n: number, startTime: string, endTime: string, extra: Record<string, unknown> = {}) => ({
  classPeriodName: `P${n}`, periodNumber: n, periodType: 'instructional', startTime, endTime, durationMinutes: 45, isAcademic: true, ...extra,
});
const stored = (id: string, extra: Record<string, unknown> = {}) => ({
  tenantId: 't', entityKey: `SCHOOL#${SCHOOL}#BELL#${id}`, entityType: 'BELLSCHEDULE', bellScheduleId: id, schoolId: SCHOOL,
  bellScheduleName: id, dayType: 'regular', classPeriods: [p(1, '10:00', '10:45'), p(2, '10:45', '11:30')],
  totalInstructionalTime: 90, effectiveDate: '2026-04-01', isDefault: false, isActive: true, periodCount: 2,
  instructionalPeriodCount: 2, createdAt: 'x', updatedAt: 'x', ...extra,
});

function build(opts: { row?: Record<string, unknown>; pages?: unknown[][]; classPeriods?: unknown[]; futureDate?: unknown; config?: unknown; school?: unknown; settings?: unknown } = {}) {
  const pages = opts.pages ?? [[]];
  const query = jest.fn(async (...args: unknown[]) => {
    const prefix = args[2] as string;
    if (prefix.includes('#PERIOD#')) return { items: opts.classPeriods ?? [], hasMore: false };
    const startKey = args[7] as { page: number } | undefined;
    const i = startKey?.page ?? 0;
    const more = i + 1 < pages.length;
    return { items: pages[i] ?? [], hasMore: more, lastEvaluatedKey: more ? Buffer.from(JSON.stringify({ page: i + 1 })).toString('base64') : undefined };
  });
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getTableName: () => 'tbl',
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) =>
      key.endsWith('#CONFIG') ? (opts.config === undefined ? HOURS : opts.config) : key === `SCHOOL#${SCHOOL}` ? opts.school
        : key === 'SETTINGS#WORKSPACE' && opts.settings ? opts.settings : opts.row),
    putItem: jest.fn().mockResolvedValue(undefined),
    deleteItem: jest.fn().mockResolvedValue(undefined),
    updateItem: jest.fn(async (..._args: unknown[]) => ({ ...opts.row })),
    firstMatch: jest.fn<Promise<unknown>, unknown[]>().mockResolvedValue(opts.futureDate),
    transactWrite: jest.fn().mockResolvedValue(undefined),
    query,
  };
  const audit = { emit: jest.fn().mockResolvedValue(undefined) };
  return { svc: new BellScheduleService(ddb as never, audit as never), ddb, audit };
}

describe('BellScheduleService.listBellSchedules', () => {
  it('reads every page, sorted by name', async () => {
    const { svc } = build({ pages: [[stored('zeta')], [stored('alpha')]] });
    const r = await svc.listBellSchedules(SCHOOL, ctx);
    expect(r.items.map((i) => i.bellScheduleId)).toEqual(['alpha', 'zeta']);
    expect(r.hasMore).toBe(false);
  });

  it('effectiveOn keeps the active schedules whose window covers the day (open-ended allowed)', async () => {
    const { svc } = build({
      pages: [[
        stored('open'),
        stored('ended', { endDate: '2026-06-30' }),
        stored('future', { effectiveDate: '2026-09-01' }),
        stored('bounded', { effectiveDate: '2026-07-01', endDate: '2026-07-31' }),
        stored('inactive', { isActive: false }),
      ]],
    });
    const r = await svc.listBellSchedules(SCHOOL, ctx, { effectiveOn: '2026-07-15' });
    expect(r.items.map((i) => i.bellScheduleId)).toEqual(['bounded', 'open']);
  });
});

describe('BellScheduleService.updateBellSchedule — same validation as create (#1627 item 9)', () => {
  it('refuses periods outside school hours, as create does', async () => {
    const dto = { classPeriods: [p(1, '08:00', '08:45'), p(2, '08:45', '09:30')] };
    const { svc, ddb } = build({ row: stored('b1') });
    await expect(svc.updateBellSchedule(SCHOOL, 'b1', updateBellScheduleSchema.parse(dto), ctx)).rejects.toThrow(BadRequestException);
    await expect(svc.createBellSchedule(SCHOOL, createBellScheduleSchema.parse({ bellScheduleName: 'x', effectiveDate: '2026-04-01', ...dto }), ctx))
      .rejects.toThrow(BadRequestException);
    expect(ddb.updateItem).not.toHaveBeenCalled();
    expect(ddb.putItem).not.toHaveBeenCalled();
  });

  it('#1638 B4: accepts 40-minute class periods when the school period length is 45', async () => {
    const dto = { classPeriods: [p(1, '12:15', '12:55', { durationMinutes: 40 }), p(2, '12:55', '13:35', { durationMinutes: 40 })] };
    const { svc, ddb } = build({ row: stored('b1') });
    await svc.updateBellSchedule(SCHOOL, 'b1', updateBellScheduleSchema.parse(dto), ctx);
    await svc.createBellSchedule(SCHOOL, createBellScheduleSchema.parse({ bellScheduleName: 'x', effectiveDate: '2026-04-01', ...dto }), ctx);
    expect(ddb.updateItem).toHaveBeenCalled();
    expect(ddb.putItem).toHaveBeenCalled();
  });

  it('a dayType-only change writes without re-checking the stored periods', async () => {
    const { svc, ddb } = build({ row: stored('b1', { classPeriods: [p(1, '07:00', '07:45')] }) });
    await svc.updateBellSchedule(SCHOOL, 'b1', { dayType: 'testing' }, ctx);
    expect(ddb.updateItem).toHaveBeenCalled();
  });

  it('counts instructional periods by periodType, not isAcademic', async () => {
    const periods = [p(1, '10:00', '10:45'), p(2, '10:45', '11:30', { periodType: 'homeroom', isAcademic: true }), p(3, '11:30', '12:15', { isAcademic: false })];
    expect(instructionalCount(periods as never)).toBe(2);
    const { svc, ddb } = build({ row: stored('b1') });
    await svc.updateBellSchedule(SCHOOL, 'b1', updateBellScheduleSchema.parse({ classPeriods: periods }), ctx);
    const values = ddb.updateItem.mock.calls[0][4] as Record<string, unknown>;
    expect(values[':instructionalPeriodCount']).toBe(2);
  });

  it('refuses a block naming a class period the school does not have', async () => {
    const { svc } = build({ row: stored('b1'), classPeriods: [{ periodId: '11111111-1111-4111-8111-111111111111' }] });
    const dto = updateBellScheduleSchema.parse({
      classPeriods: [p(1, '10:00', '10:45', { classPeriodId: '22222222-2222-4222-8222-222222222222' })],
    });
    await expect(svc.updateBellSchedule(SCHOOL, 'b1', dto, ctx)).rejects.toMatchObject({
      response: { code: 'BELL_PERIOD_UNKNOWN_CLASS_PERIOD' },
    });
  });

  it('#1638 B1: stores each class block\'s class period, resolved by name, never by number', async () => {
    const cps = [
      { periodId: '11111111-1111-4111-8111-111111111111', classPeriodName: 'P1', sortOrder: 2, startTime: '10:00', endTime: '10:45' },
      { periodId: '22222222-2222-4222-8222-222222222222', classPeriodName: 'P2', sortOrder: 1, startTime: '10:45', endTime: '11:30' },
    ];
    const { svc, ddb } = build({ row: stored('b1'), classPeriods: cps });
    await svc.updateBellSchedule(SCHOOL, 'b1', updateBellScheduleSchema.parse({ classPeriods: [p(1, '10:00', '10:45'), p(2, '10:45', '11:30')] }), ctx);
    const blocks = (ddb.updateItem.mock.calls[0][4] as Record<string, Array<{ classPeriodId?: string }>>)[':classPeriods'];
    expect(blocks.map((b) => b.classPeriodId)).toEqual([cps[0].periodId, cps[1].periodId]);
  });

  it('#1638 B1: a stored id whose class period was deleted is resolved again, not refused', async () => {
    const gone = '33333333-3333-4333-8333-333333333333';
    const cps = [{ periodId: '11111111-1111-4111-8111-111111111111', classPeriodName: 'P1', sortOrder: 0, startTime: '10:00', endTime: '10:45' }];
    const { svc, ddb } = build({ row: stored('b1', { classPeriods: [p(1, '10:00', '10:45', { classPeriodId: gone })] }), classPeriods: cps });
    await svc.updateBellSchedule(SCHOOL, 'b1', updateBellScheduleSchema.parse({ classPeriods: [p(1, '10:00', '10:45', { classPeriodId: gone })] }), ctx);
    const blocks = (ddb.updateItem.mock.calls[0][4] as Record<string, Array<{ classPeriodId?: string }>>)[':classPeriods'];
    expect(blocks[0].classPeriodId).toBe(cps[0].periodId);
  });

  it('#1638 B1: create stores resolved ids too (the preset path goes through create)', async () => {
    const cps = [{ periodId: '11111111-1111-4111-8111-111111111111', classPeriodName: 'P1', sortOrder: 1, startTime: '10:00', endTime: '10:45' }];
    const { svc, ddb } = build({ classPeriods: cps });
    await svc.createBellSchedule(SCHOOL, createBellScheduleSchema.parse({ bellScheduleName: 'x', effectiveDate: '2026-04-01', classPeriods: [p(1, '10:00', '10:45')] }), ctx);
    const item = ddb.putItem.mock.calls[0][1] as { classPeriods: Array<{ classPeriodId?: string }> };
    expect(item.classPeriods[0].classPeriodId).toBe(cps[0].periodId);
  });

  it('audits the fields touched, without values', async () => {
    const { svc, audit } = build({ row: stored('b1') });
    await svc.updateBellSchedule(SCHOOL, 'b1', { bellScheduleName: 'Renamed' }, ctx);
    expect(audit.emit).toHaveBeenCalledWith(ctx, expect.objectContaining({
      targetEntity: 'BELL_SCHEDULE', targetEntityId: 'b1', action: 'update',
      changes: [{ field: 'bellScheduleName', oldValue: null, newValue: null }],
    }));
  });
});

describe('BellScheduleService.createBellSchedule — audit', () => {
  it('audits a create with field names only', async () => {
    const { svc, audit } = build();
    const dto = createBellScheduleSchema.parse({ bellScheduleName: 'Regular', effectiveDate: '2026-04-01', classPeriods: [p(1, '10:00', '10:45')] });
    const r = await svc.createBellSchedule(SCHOOL, dto, ctx);
    const call = audit.emit.mock.calls[0][1];
    expect(call).toMatchObject({ targetEntity: 'BELL_SCHEDULE', targetEntityId: r.bellScheduleId, action: 'create' });
    expect(call.changes.every((c: { oldValue: unknown; newValue: unknown }) => c.oldValue === null && c.newValue === null)).toBe(true);
    expect(call.changes.map((c: { field: string }) => c.field)).toContain('bellScheduleName');
  });
});

describe('BellScheduleService.deleteBellSchedule — referential checks (#1627 item 8)', () => {
  it('the preset default can be deleted once shift bells cover every grade', async () => {
    const preset = stored('preset', { isDefault: true });
    const shifts = [stored('morning', { gradeLevels: ['4', '5'] }), stored('day', { gradeLevels: ['1', '2', '3'] })];
    const { svc, ddb } = build({ row: preset, pages: [[preset, ...shifts]], school: { enabledGradeLevels: ['1', '2', '3', '4', '5'] } });
    await svc.deleteBellSchedule(SCHOOL, 'preset', ctx);
    expect(ddb.deleteItem).toHaveBeenCalled();
  });

  it('409 BELL_LEAVES_GRADES_UNCOVERED when deleting a bell leaves a grade with no bell', async () => {
    const preset = stored('preset', { isDefault: true });
    const morning = stored('morning', { gradeLevels: ['4', '5'] });
    const { svc, ddb } = build({ row: preset, pages: [[preset, morning]], school: { enabledGradeLevels: ['1', '4', '5'] } });
    const err = await svc.deleteBellSchedule(SCHOOL, 'preset', ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'BELL_LEAVES_GRADES_UNCOVERED', meta: { gradeLevels: ['1'] } });
    expect(ddb.deleteItem).not.toHaveBeenCalled();
  });

  it('409 BELL_SCHEDULE_IN_USE when a CalendarDate from today on uses it', async () => {
    const { svc, ddb } = build({ row: stored('b1'), futureDate: { date: '2099-01-01' } });
    const err = await svc.deleteBellSchedule(SCHOOL, 'b1', ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'BELL_SCHEDULE_IN_USE', reason: 'calendar_dates' });
    const opts = ddb.firstMatch.mock.calls[0][3] as { filterExpression: string; expressionAttributeValues: Record<string, string> };
    expect(opts.filterExpression).toBe('bellScheduleId = :bellScheduleId AND #date >= :today');
    expect(opts.expressionAttributeValues[':today']).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(ddb.deleteItem).not.toHaveBeenCalled();
  });

  it('deletes when only past dates (or none) use it, and audits', async () => {
    const { svc, ddb, audit } = build({ row: stored('b1') });
    await svc.deleteBellSchedule(SCHOOL, 'b1', ctx);
    expect(ddb.deleteItem).toHaveBeenCalled();
    expect(audit.emit).toHaveBeenCalledWith(ctx, expect.objectContaining({ targetEntity: 'BELL_SCHEDULE', action: 'delete', changes: [] }));
  });
});

describe('BellScheduleService — shifts and grade bells (#1638 B3/B5)', () => {
  const SCHOOL_ROW = { enabledGradeLevels: ['PG', 'NUR', 'LKG', 'UKG', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'] };
  const morning = { bellScheduleName: 'Morning shift', effectiveDate: '2026-04-01', startTime: '06:00', endTime: '09:00', gradeLevels: ['PG', 'NUR', 'NUR'], classPeriods: [p(1, '06:00', '06:40'), p(2, '06:40', '07:20')] };

  it('a shift with its own hours may start before the school day; its grades are stored once', async () => {
    const { svc, ddb } = build({ school: SCHOOL_ROW });
    const r = await svc.createBellSchedule(SCHOOL, createBellScheduleSchema.parse(morning), ctx);
    expect(r.gradeLevels).toEqual(['PG', 'NUR']);
    expect(ddb.transactWrite.mock.calls[0][1][0].Put.Item).toMatchObject({ startTime: '06:00', endTime: '09:00', gradeLevels: ['PG', 'NUR'] });
  });

  it('blocks outside the shift\'s own hours, or hours that end before they start, are refused', async () => {
    const { svc } = build({ school: SCHOOL_ROW });
    await expect(svc.createBellSchedule(SCHOOL, createBellScheduleSchema.parse({ ...morning, endTime: '07:00' }), ctx)).rejects.toThrow(/its own hours/);
    await expect(svc.createBellSchedule(SCHOOL, createBellScheduleSchema.parse({ ...morning, startTime: '09:00', endTime: '06:00' }), ctx))
      .rejects.toMatchObject({ response: { code: 'BELL_HOURS_INVALID' } });
  });

  it('without its own hours, a bell is still checked against the school day', async () => {
    const { svc } = build({ school: SCHOOL_ROW });
    const { startTime: _s, endTime: _e, ...noHours } = morning;
    await expect(svc.createBellSchedule(SCHOOL, createBellScheduleSchema.parse(noHours), ctx)).rejects.toThrow(/school hours/);
  });

  it('refuses a grade the school does not run, and grades on the default', async () => {
    const { svc } = build({ school: SCHOOL_ROW });
    await expect(svc.createBellSchedule(SCHOOL, createBellScheduleSchema.parse({ ...morning, gradeLevels: ['11'] }), ctx))
      .rejects.toMatchObject({ response: { code: 'BELL_UNKNOWN_GRADE', meta: { gradeLevels: ['11'] } } });
    await expect(svc.createBellSchedule(SCHOOL, createBellScheduleSchema.parse({ ...morning, isDefault: true }), ctx))
      .rejects.toMatchObject({ response: { code: 'BELL_DEFAULT_HAS_GRADES' } });
  });

  it('409 when another active bell of the same day type already times the grade on overlapping dates', async () => {
    const other = stored('day-shift', { gradeLevels: ['Nursery', 'NUR'], bellScheduleName: 'Day shift' });
    const { svc } = build({ school: SCHOOL_ROW, pages: [[other]] });
    await expect(svc.createBellSchedule(SCHOOL, createBellScheduleSchema.parse(morning), ctx))
      .rejects.toMatchObject({ response: { code: 'BELL_GRADE_CONFLICT', meta: { bellScheduleId: 'day-shift', gradeLevels: ['NUR'] } } });
    const ended = build({ school: SCHOOL_ROW, pages: [[{ ...other, endDate: '2026-03-31' }]] });
    await expect(ended.svc.createBellSchedule(SCHOOL, createBellScheduleSchema.parse(morning), ctx)).resolves.toBeDefined();
    const exam = build({ school: SCHOOL_ROW, pages: [[{ ...other, dayType: 'testing' }]] });
    await expect(exam.svc.createBellSchedule(SCHOOL, createBellScheduleSchema.parse(morning), ctx)).resolves.toBeDefined();
  });

  it('update: grades are checked against the stored bell and other bells, excluding itself; clearing them stores []', async () => {
    const self = stored('morning', { gradeLevels: ['NUR'] });
    const { svc, ddb } = build({ row: self, school: SCHOOL_ROW, pages: [[self]] });
    await svc.updateBellSchedule(SCHOOL, 'morning', updateBellScheduleSchema.parse({ gradeLevels: ['NUR', 'PG'] }), ctx);
    expect(ddb.transactWrite.mock.calls[0][1][0].Update.ExpressionAttributeValues).toMatchObject({ ':gradeLevels': ['NUR', 'PG'] });
    await svc.updateBellSchedule(SCHOOL, 'morning', updateBellScheduleSchema.parse({ gradeLevels: [] }), ctx);
    expect(ddb.updateItem.mock.calls[0][4]).toMatchObject({ ':gradeLevels': [] });
    await expect(svc.updateBellSchedule(SCHOOL, 'morning', updateBellScheduleSchema.parse({ isDefault: true }), ctx))
      .rejects.toMatchObject({ response: { code: 'BELL_DEFAULT_HAS_GRADES' } });
  });

  it('update: new hours re-check a graded shift\'s stored blocks', async () => {
    const self = stored('morning', { startTime: '06:00', endTime: '09:00', gradeLevels: ['NUR'], classPeriods: [p(1, '06:00', '06:40')] });
    const { svc, ddb } = build({ row: self });
    await expect(svc.updateBellSchedule(SCHOOL, 'morning', updateBellScheduleSchema.parse({ startTime: '06:30' }), ctx)).rejects.toThrow(/its own hours/);
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it('own hours without grades are not a shift: the bell is checked against the school day', async () => {
    const { svc } = build({ school: SCHOOL_ROW });
    const { gradeLevels: _g, ...ungraded } = morning;
    await expect(svc.createBellSchedule(SCHOOL, createBellScheduleSchema.parse(ungraded), ctx)).rejects.toThrow(/school hours: First period starts at 06:00, before school start time 10:00/);
  });

  it('a preset bell (hours = its first and last block, no grades) takes a block past its last one on a classPeriods-only PATCH', async () => {
    const preset = stored('preset', { startTime: '10:00', endTime: '11:30' });
    const { svc, ddb } = build({ row: preset });
    const classPeriods = [p(1, '10:00', '10:45'), p(2, '10:45', '11:30'), p(3, '11:30', '12:15')];
    await expect(svc.updateBellSchedule(SCHOOL, 'preset', updateBellScheduleSchema.parse({ classPeriods }), ctx)).resolves.toBeDefined();
    expect(ddb.updateItem).toHaveBeenCalled();
    const late = [...classPeriods, p(4, '15:45', '16:30')];
    await expect(svc.updateBellSchedule(SCHOOL, 'preset', updateBellScheduleSchema.parse({ classPeriods: late }), ctx)).rejects.toThrow(/school hours: Last period ends at 16:30, after school end time 16:00/);
  });

  it('a graded shift\'s classPeriods-only PATCH is still checked against its own hours, in its own words', async () => {
    const self = stored('morning', { startTime: '06:00', endTime: '09:00', gradeLevels: ['NUR'], classPeriods: [p(1, '06:00', '06:40')] });
    const { svc, ddb } = build({ row: self });
    await expect(svc.updateBellSchedule(SCHOOL, 'morning', updateBellScheduleSchema.parse({ classPeriods: [p(1, '06:00', '06:40'), p(2, '08:40', '09:20')] }), ctx))
      .rejects.toThrow(/its own hours: Last period ends at 09:20, after the bell's end time 09:00/);
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it('a bell with grades cannot be set as the default', async () => {
    const { svc, ddb } = build({ row: stored('morning', { gradeLevels: ['NUR'] }) });
    await expect(svc.setDefaultSchedule(SCHOOL, 'morning', ctx)).rejects.toMatchObject({ response: { code: 'BELL_DEFAULT_HAS_GRADES' } });
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });
});

describe('BellScheduleService.bellsOutsideSchoolHours (#1694)', () => {
  const narrowed = { startTime: '10:30', endTime: '16:00' };

  describe("today is the school's day, not the UTC date (#1967)", () => {
    afterEach(() => jest.useRealTimers());

    it('treats a bell that ended on the UTC date as ended once Kathmandu is on the next day', async () => {
      // 20:00 UTC on 16 Dec is 01:45 on 17 Dec in Kathmandu.
      jest.useFakeTimers({ now: new Date('2026-12-16T20:00:00Z'), advanceTimers: true });
      const settings = { regional: { defaultTimezone: 'Asia/Kathmandu' } };
      const { svc } = build({ settings, pages: [[stored('ended', { endDate: '2026-12-16' })]] });
      expect(await svc.bellsOutsideSchoolHours({} as never, SCHOOL, narrowed, ctx)).toEqual([]);
    });

    it('keeps the bell live on its last day in the school timezone', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-16T12:00:00Z'), advanceTimers: true });
      const settings = { regional: { defaultTimezone: 'Asia/Kathmandu' } };
      const { svc } = build({ settings, pages: [[stored('ended', { endDate: '2026-12-16' })]] });
      expect(await svc.bellsOutsideSchoolHours({} as never, SCHOOL, narrowed, ctx)).toEqual([{ bellScheduleId: 'ended', bellScheduleName: 'ended' }]);
    });
  });

  it('names the live school-wide bells whose class blocks fall outside, across pages', async () => {
    const { svc } = build({ pages: [[stored('regular')], [stored('late', { classPeriods: [p(1, '11:00', '11:45')] })]] });
    const out = await svc.bellsOutsideSchoolHours({} as never, SCHOOL, narrowed, ctx);
    expect(out).toEqual([{ bellScheduleId: 'regular', bellScheduleName: 'regular' }]);
  });

  it('skips inactive and ended bells, and shifts checked against their own hours', async () => {
    const { svc } = build({
      pages: [[
        stored('inactive', { isActive: false }),
        stored('ended', { endDate: '2000-01-01' }),
        stored('shift', { gradeLevels: ['1'], startTime: '06:00', endTime: '11:00' }),
      ]],
    });
    expect(await svc.bellsOutsideSchoolHours({} as never, SCHOOL, narrowed, ctx)).toEqual([]);
  });

  it('still checks a graded bell with no hours of its own, and ignores breaks outside', async () => {
    const { svc } = build({
      pages: [[
        stored('graded-no-hours', { gradeLevels: ['1'] }),
        stored('early-assembly', { classPeriods: [p(0, '10:00', '10:30', { periodType: 'assembly' }), p(1, '10:30', '11:15')] }),
      ]],
    });
    const out = await svc.bellsOutsideSchoolHours({} as never, SCHOOL, narrowed, ctx);
    expect(out.map((b) => b.bellScheduleId)).toEqual(['graded-no-hours']);
  });
});

describe('BellScheduleService.updateBellSchedule — an end date can be cleared', () => {
  it('endDate: null removes the end so the bell runs open-ended again', async () => {
    const { svc, ddb } = build({ row: stored('winter', { endDate: '2027-02-15' }) });
    await svc.updateBellSchedule(SCHOOL, 'winter', updateBellScheduleSchema.parse({ endDate: null }), ctx);
    const expression = ddb.updateItem.mock.calls[0][3] as string;
    expect(expression).toMatch(/ REMOVE endDate$/);
    expect(expression).not.toContain(':endDate');
  });

  it('a date still sets the end, and an empty string is still refused', () => {
    expect(updateBellScheduleSchema.parse({ endDate: '2027-03-01' }).endDate).toBe('2027-03-01');
    expect(updateBellScheduleSchema.safeParse({ endDate: '' }).success).toBe(false);
  });
});

describe('BellScheduleService.updateBellSchedule — a seasonal end may not leave grades with no bell', () => {
  const school = { enabledGradeLevels: ['1', '2'] };
  const summer = stored('summer', { gradeLevels: ['1', '2'], effectiveDate: '2026-04-14' });

  it('409 when ending the only bell for grades leaves them uncovered the next day', async () => {
    const { svc, ddb } = build({ row: summer, pages: [[summer]], school });
    const err = await svc.updateBellSchedule(SCHOOL, 'summer', updateBellScheduleSchema.parse({ endDate: '2099-11-30' }), ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'BELL_LEAVES_GRADES_UNCOVERED', meta: { date: '2099-12-01', gradeLevels: ['1', '2'] } });
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it('a winter bell starting the next day lets the summer bell end', async () => {
    const winter = stored('winter', { gradeLevels: ['1', '2'], effectiveDate: '2099-12-01' });
    const { svc, ddb } = build({ row: summer, pages: [[summer, winter]], school });
    await svc.updateBellSchedule(SCHOOL, 'summer', updateBellScheduleSchema.parse({ endDate: '2099-11-30' }), ctx);
    expect(ddb.transactWrite).toHaveBeenCalled();
  });

  it('ending it is refused when the winter bell that follows has its own end, leaving a later gap', async () => {
    const winter = stored('winter', { gradeLevels: ['1', '2'], effectiveDate: '2099-12-01', endDate: '2100-02-15' });
    const { svc } = build({ row: summer, pages: [[summer, winter]], school });
    const err = await svc.updateBellSchedule(SCHOOL, 'summer', updateBellScheduleSchema.parse({ endDate: '2099-11-30' }), ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'BELL_LEAVES_GRADES_UNCOVERED', meta: { date: '2100-02-16' } });
  });

  it('turning off the preset is refused while a grade has no shift', async () => {
    const preset = stored('preset', { isDefault: true });
    const morning = stored('morning', { gradeLevels: ['2'] });
    const { svc } = build({ row: preset, pages: [[preset, morning]], school });
    const err = await svc.updateBellSchedule(SCHOOL, 'preset', { isActive: false }, ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'BELL_LEAVES_GRADES_UNCOVERED', meta: { gradeLevels: ['1'] } });
  });
});

describe('BellScheduleService — a shift-only school swaps its seasonal bell (#1714 review)', () => {
  // A stateful table: creates and the swap transaction change what later reads see, and the grade-clash check runs for real.
  function school(opts: { beforeCommit?: () => Promise<void> } = {}) {
    const rows = new Map<string, Record<string, unknown>>();
    const apply = (item: Record<string, unknown>) => rows.set(item.entityKey as string, item);
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: () => 'tbl',
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) =>
        key.endsWith('#CONFIG') ? HOURS : key === `SCHOOL#${SCHOOL}` ? { enabledGradeLevels: ['1', '2'] } : rows.get(key) ?? null),
      putItem: jest.fn(async (_c: unknown, item: Record<string, unknown>) => apply(item)),
      updateItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows.get(key)),
      deleteItem: jest.fn(),
      firstMatch: jest.fn().mockResolvedValue(undefined),
      transactWrite: jest.fn(async (_c: unknown, items: Array<Record<string, any>>) => {
        await opts.beforeCommit?.();
        // The marker's condition is enforced, as DynamoDB would.
        const reasons = items.map((it) => {
          const put = it.Put;
          if (!put || put.Item.entityType !== 'BELL_WRITE_MARKER') return { Code: 'None' };
          const current = rows.get(put.Item.entityKey);
          const ok = put.ConditionExpression === 'attribute_not_exists(entityKey)'
            ? !current : current?.version === put.ExpressionAttributeValues[':markerVersion'];
          return { Code: ok ? 'None' : 'ConditionalCheckFailed' };
        });
        if (reasons.some((r) => r.Code !== 'None')) {
          throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: reasons });
        }
        for (const it of items) {
          if (it.Put) apply(it.Put.Item);
          if (it.Update) {
            const row = { ...rows.get(it.Update.Key.entityKey)! };
            if (String(it.Update.UpdateExpression).startsWith('REMOVE endDate')) delete row.endDate;
            else row.endDate = it.Update.ExpressionAttributeValues[':end'] ?? it.Update.ExpressionAttributeValues[':prev'];
            rows.set(it.Update.Key.entityKey, row);
          }
          if (it.Delete) rows.delete(it.Delete.Key.entityKey);
        }
      }),
      query: jest.fn(async (...args: unknown[]) => {
        const prefix = args[2] as string;
        if (prefix.includes('#PERIOD#')) return { items: [], hasMore: false };
        return { items: [...rows.values()].filter((r) => r.entityType === 'BELLSCHEDULE'), hasMore: false };
      }),
    };
    const svc = new BellScheduleService(ddb as never, { emit: jest.fn().mockResolvedValue(undefined) } as never);
    const create = (name: string, effectiveDate: string, extra: Record<string, unknown> = {}) =>
      svc.createBellSchedule(SCHOOL, createBellScheduleSchema.parse({
        bellScheduleName: name, effectiveDate, gradeLevels: ['1', '2'],
        classPeriods: [p(1, '10:00', '10:45'), p(2, '10:45', '11:30')], ...extra,
      }), ctx);
    const byName = (name: string) => [...rows.values()].find((r) => r.bellScheduleName === name)!;
    return { svc, ddb, create, byName };
  }

  it('creating the winter bell ends the summer bell the day before, in one transaction', async () => {
    const { ddb, create, byName } = school();
    await create('Summer', '2026-04-14');
    await create('Winter', '2099-01-05');
    expect(byName('Summer').endDate).toBe('2099-01-04');
    expect(byName('Winter').endDate).toBeUndefined();
    expect(ddb.transactWrite).toHaveBeenCalledTimes(2);
    expect(ddb.transactWrite.mock.calls[1][1]).toHaveLength(3);
  });

  it('spring after winter swaps again, and the summer bell is untouched', async () => {
    const { create, byName } = school();
    await create('Summer', '2026-04-14');
    await create('Winter', '2099-01-05');
    await create('Spring', '2099-03-01');
    expect(byName('Summer').endDate).toBe('2099-01-04');
    expect(byName('Winter').endDate).toBe('2099-02-28');
  });

  it('a winter bell with its own end date is refused when nothing times the grades after it', async () => {
    const { create, byName } = school();
    await create('Summer', '2026-04-14');
    const err = await create('Winter', '2099-01-05', { endDate: '2099-02-28' }).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'BELL_LEAVES_GRADES_UNCOVERED', meta: { date: '2099-03-01', gradeLevels: ['1', '2'] } });
    expect(byName('Summer').endDate).toBeUndefined();
  });

  it('the create reports the bells it ended', async () => {
    const { create, byName } = school();
    await create('Summer', '2026-04-14');
    const winter = await create('Winter', '2099-01-05');
    expect(winter.endedBellScheduleIds).toEqual([byName('Summer').bellScheduleId]);
  });

  it('turning off or moving a future successor is refused: its predecessor already ends the day before', async () => {
    const { svc, create, byName } = school();
    await create('Summer', '2026-04-14');
    await create('Winter', '2099-01-05');
    const id = byName('Winter').bellScheduleId as string;
    const off = await svc.updateBellSchedule(SCHOOL, id, updateBellScheduleSchema.parse({ isActive: false }), ctx).catch((e) => e);
    expect(off.getResponse()).toMatchObject({ code: 'BELL_LEAVES_GRADES_UNCOVERED', meta: { date: '2099-01-05' } });
    const later = await svc.updateBellSchedule(SCHOOL, id, updateBellScheduleSchema.parse({ effectiveDate: '2099-02-01' }), ctx).catch((e) => e);
    expect(later.getResponse()).toMatchObject({ code: 'BELL_LEAVES_GRADES_UNCOVERED', meta: { date: '2099-01-05' } });
  });

  it('deleting a confirmed swap reopens the bell it ended, in one transaction (#1762)', async () => {
    const { svc, ddb, create, byName } = school();
    await create('Summer', '2026-04-14');
    await create('Winter', '2099-01-05');
    expect(byName('Winter').supersededEnds).toEqual([{ bellScheduleId: byName('Summer').bellScheduleId, previousEndDate: null }]);
    await svc.deleteBellSchedule(SCHOOL, byName('Winter').bellScheduleId as string, ctx);
    expect(byName('Winter')).toBeUndefined();
    expect(byName('Summer').endDate).toBeUndefined();
    expect(ddb.deleteItem).not.toHaveBeenCalled();
  });

  it('delete leaves alone a bell someone changed since the swap, and still refuses if grades would lose their bell', async () => {
    const { svc, create, byName } = school();
    await create('Summer', '2026-04-14');
    await create('Winter', '2099-01-05');
    (byName('Summer') as { endDate?: string }).endDate = '2099-01-02';
    const err = await svc.deleteBellSchedule(SCHOOL, byName('Winter').bellScheduleId as string, ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'BELL_LEAVES_GRADES_UNCOVERED' });
  });

  it('a PATCH that makes a later bell time all of an earlier bell\'s grades ends it too, in one transaction', async () => {
    const { svc, ddb, create, byName } = school();
    await create('Summer', '2026-04-14');
    await create('Winter', '2099-01-05', { gradeLevels: ['1'] });
    expect(byName('Summer').endDate).toBeUndefined();
    const id = byName('Winter').bellScheduleId as string;
    const res = await svc.updateBellSchedule(SCHOOL, id, updateBellScheduleSchema.parse({ gradeLevels: ['1', '2'] }), ctx);
    expect(byName('Summer').endDate).toBe('2099-01-04');
    expect(res.endedBellScheduleIds).toEqual([byName('Summer').bellScheduleId]);
    expect(ddb.transactWrite.mock.calls.at(-1)![1]).toHaveLength(3);
  });

  it('a PATCH that moves a bell onto another bell\'s start day for the same grade is a grade conflict', async () => {
    const { svc, create, byName } = school();
    await create('Summer', '2026-04-14');
    await create('Winter', '2099-01-05', { gradeLevels: ['1'] });
    const err = await svc.updateBellSchedule(SCHOOL, byName('Winter').bellScheduleId as string,
      updateBellScheduleSchema.parse({ effectiveDate: '2026-04-14' }), ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'BELL_GRADE_CONFLICT' });
  });

  it('a bell starting on the same day as another for the same grades is still a grade conflict', async () => {
    const { create } = school();
    await create('Summer', '2099-01-05');
    const err = await create('Winter', '2099-01-05').catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'BELL_GRADE_CONFLICT' });
  });

  it('#1729: two interleaved creates for the same grade and start day: one lands, the other is a grade conflict', async () => {
    // Neither create commits until both have passed their grade-clash check.
    let arrived = 0;
    let release!: () => void;
    const bothChecked = new Promise<void>((r) => { release = r; });
    const { create, byName } = school({ beforeCommit: async () => { if (++arrived === 2) release(); await bothChecked; } });
    const [a, b] = await Promise.allSettled([create('Summer', '2099-01-05'), create('Winter', '2099-01-05')]);
    const outcomes = [a, b].map((r) => r.status);
    expect(outcomes.sort()).toEqual(['fulfilled', 'rejected']);
    const lost = (a.status === 'rejected' ? a : b) as PromiseRejectedResult;
    expect(lost.reason.getResponse()).toMatchObject({ code: 'BELL_GRADE_CONFLICT' });
    expect([byName('Summer'), byName('Winter')].filter(Boolean)).toHaveLength(1);
  });

  it('#1729: interleaved creates for different grades both land after a retry', async () => {
    let arrived = 0;
    let release!: () => void;
    const bothChecked = new Promise<void>((r) => { release = r; });
    const { create, byName } = school({ beforeCommit: async () => { if (arrived < 2 && ++arrived === 2) release(); await bothChecked; } });
    await Promise.all([
      create('One', '2099-01-05', { gradeLevels: ['1'] }),
      create('Two', '2099-01-05', { gradeLevels: ['2'] }),
    ]);
    expect(byName('One')).toBeDefined();
    expect(byName('Two')).toBeDefined();
  });

  it('#1727: a swap that starts before today is refused unless confirmed; today or later is unchanged', async () => {
    const { create, byName } = school();
    await create('Summer', '2020-04-14');
    const err = await create('Winter', '2021-01-05').catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'BELL_BACKDATED_SWAP', meta: { effectiveDate: '2021-01-05', bellScheduleIds: [byName('Summer').bellScheduleId] } });
    expect(byName('Summer').endDate).toBeUndefined();
    await create('Winter', '2021-01-05', { confirmBackdatedSwap: true });
    expect(byName('Summer').endDate).toBe('2021-01-04');
    expect(byName('Winter').confirmBackdatedSwap).toBeUndefined();
    await expect(create('Spring', new Date().toISOString().slice(0, 10))).resolves.toBeDefined();
  });

  it('#1717: a second live bell with the same name is refused, whatever its case and spaces', async () => {
    const { create } = school();
    await create('Summer', '2099-01-05', { gradeLevels: ['1'] });
    const err = await create(' summer ', '2099-01-05', { gradeLevels: ['2'] }).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'BELL_NAME_TAKEN' });
  });
});

describe('BellScheduleService — error codes (#1717)', () => {
  it('a period outside the hours carries a code and names the period', async () => {
    const { svc } = build();
    const dto = createBellScheduleSchema.parse({ bellScheduleName: 'x', effectiveDate: '2099-04-01', classPeriods: [p(1, '10:00', '10:45'), p(2, '15:45', '16:30')] });
    const err = await svc.createBellSchedule(SCHOOL, dto, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({
      code: 'BELL_PERIOD_OUTSIDE_HOURS',
      meta: { hoursOf: 'school', startTime: '10:00', endTime: '16:00', periods: [{ classPeriodName: 'P2', startTime: '15:45', endTime: '16:30' }] },
    });
  });

  it('a rename onto another live bell\'s name is refused; an ended bell\'s name is free', async () => {
    const live = stored('other', { bellScheduleName: 'Day shift' });
    const gone = stored('gone', { bellScheduleName: 'Old bell', endDate: '2020-01-01' });
    const { svc } = build({ row: stored('b1'), pages: [[stored('b1'), live, gone]] });
    await expect(svc.updateBellSchedule(SCHOOL, 'b1', { bellScheduleName: 'DAY SHIFT' }, ctx))
      .rejects.toMatchObject({ response: { code: 'BELL_NAME_TAKEN', meta: { bellScheduleId: 'other' } } });
    await expect(svc.updateBellSchedule(SCHOOL, 'b1', { bellScheduleName: 'Old bell' }, ctx)).resolves.toBeDefined();
  });
});

describe('BellScheduleService — the pilot school\'s shift year (split at Shrawan, merge at Baisakh)', () => {
  // Baisakh to Asadh the whole school runs one morning bell; Shrawan to
  // Chaitra Grades 4 to 10 keep a morning shift and PG to Grade 3 move to a
  // day shift; winter periods shrink; next Baisakh it is one bell again.
  const GRADES = ['PG', 'NUR', 'LKG', 'UKG', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'];
  const JUNIOR = ['PG', 'NUR', 'LKG', 'UKG', '1', '2', '3'];
  const SENIOR = ['4', '5', '6', '7', '8', '9', '10'];
  const WIDE = { startTime: '05:00', endTime: '17:00' };
  function school() {
    const rows = new Map<string, Record<string, unknown>>();
    const apply = (item: Record<string, unknown>) => rows.set(item.entityKey as string, item);
    const ddb = {
      getClient: jest.fn().mockResolvedValue({}),
      getTableName: () => 'tbl',
      getItem: jest.fn(async (_c: unknown, _t: string, key: string) =>
        key.endsWith('#CONFIG') ? { ...HOURS, ...WIDE } : key === `SCHOOL#${SCHOOL}` ? { enabledGradeLevels: GRADES } : rows.get(key) ?? null),
      putItem: jest.fn(async (_c: unknown, item: Record<string, unknown>) => apply(item)),
      updateItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows.get(key)),
      deleteItem: jest.fn(),
      firstMatch: jest.fn().mockResolvedValue(undefined),
      transactWrite: jest.fn(async (_c: unknown, items: Array<Record<string, any>>) => {
        for (const it of items) {
          if (it.Put) apply(it.Put.Item);
          if (it.Update) {
            const row = rows.get(it.Update.Key.entityKey)!;
            const v = it.Update.ExpressionAttributeValues;
            rows.set(it.Update.Key.entityKey, {
              ...row,
              ...(v[':end'] !== undefined && { endDate: v[':end'] }),
              ...(v[':true'] !== undefined && { isDefault: true }),
              ...(v[':false'] !== undefined && { isDefault: false }),
            });
          }
        }
      }),
      query: jest.fn(async (...args: unknown[]) => {
        const prefix = args[2] as string;
        if (prefix.includes('#PERIOD#')) return { items: [], hasMore: false };
        return { items: [...rows.values()].filter((r) => r.entityType === 'BELLSCHEDULE'), hasMore: false };
      }),
    };
    const svc = new BellScheduleService(ddb as never, { emit: jest.fn().mockResolvedValue(undefined) } as never);
    const create = (name: string, effectiveDate: string, gradeLevels: string[] | undefined, hours: [string, string], blocks: Array<[string, string]>, isDefault = false, extra: Record<string, unknown> = {}) =>
      svc.createBellSchedule(SCHOOL, createBellScheduleSchema.parse({
        bellScheduleName: name, effectiveDate, ...(gradeLevels && { gradeLevels }), startTime: hours[0], endTime: hours[1],
        classPeriods: blocks.map(([s, e], i) => p(i + 1, s, e)), isDefault, ...extra,
      }), ctx);
    const byName = (name: string) => [...rows.values()].find((r) => r.bellScheduleName === name)!;
    const bells = () => [...rows.values()] as never as BellSchedule[];
    return { svc, ddb, create, byName, bells, rows };
  }
  const MORNING: Array<[string, string]> = [['05:45', '06:30'], ['06:30', '07:15']];
  const MORNING_WINTER: Array<[string, string]> = [['05:45', '06:25'], ['06:25', '07:05']];
  const DAY: Array<[string, string]> = [['11:45', '12:30'], ['12:30', '13:15']];
  const whichBell = (bells: BellSchedule[], date: string, grade: string) =>
    pickEffectiveDefault(bells.filter((b) => b.isActive !== false), date, 1 as never, grade)?.bellScheduleName;
  // The year is set up before it starts (#1727 refuses swaps that start before today).
  beforeEach(() => {
    jest.useFakeTimers({
      now: new Date('2026-04-01T00:00:00Z'),
      doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
    });
  });
  afterEach(() => jest.useRealTimers());

  it('split, winter shrink and merge: every grade has exactly the bell the principal described on each date', async () => {
    const { create, byName, bells, ddb } = school();
    await create('Whole school', '2026-04-14', GRADES, ['05:45', '10:30'], MORNING);
    // Shrawan 1: the morning shift is created first; PG to 3 keep the whole-school bell until the day shift exists.
    await create('Morning shift', '2026-07-17', SENIOR, ['05:45', '10:30'], MORNING);
    expect(byName('Whole school').endDate).toBeUndefined();
    expect(whichBell(bells(), '2026-07-20', '5')).toBe('Morning shift');
    expect(whichBell(bells(), '2026-07-20', 'NUR')).toBe('Whole school');
    // The day shift completes the split: the whole-school bell ends on the last day of Asadh, in one transaction.
    await create('Day shift', '2026-07-17', JUNIOR, ['11:45', '16:15'], DAY);
    expect(byName('Whole school').endDate).toBe('2026-07-16');
    expect(ddb.transactWrite.mock.calls.at(-1)![1]).toHaveLength(3);
    // Winter: shorter morning periods from Poush 1 replace the morning shift only.
    await create('Morning shift (winter)', '2026-12-16', SENIOR, ['05:45', '10:30'], MORNING_WINTER);
    expect(byName('Morning shift').endDate).toBe('2026-12-15');
    expect(byName('Day shift').endDate).toBeUndefined();
    // Baisakh 1: one bell for the whole school ends both shifts the day before, in one transaction.
    await create('Whole school 2084', '2027-04-14', GRADES, ['05:45', '10:30'], MORNING);
    expect(byName('Morning shift (winter)').endDate).toBe('2027-04-13');
    expect(byName('Day shift').endDate).toBe('2027-04-13');
    expect(ddb.transactWrite.mock.calls.at(-1)![1]).toHaveLength(4);

    const year = bells();
    expect(whichBell(year, '2026-05-01', 'NUR')).toBe('Whole school');
    expect(whichBell(year, '2026-05-01', '8')).toBe('Whole school');
    expect(whichBell(year, '2026-08-01', 'NUR')).toBe('Day shift');
    expect(whichBell(year, '2026-08-01', '8')).toBe('Morning shift');
    expect(whichBell(year, '2027-01-05', '8')).toBe('Morning shift (winter)');
    expect(whichBell(year, '2027-01-05', '1')).toBe('Day shift');
    expect(whichBell(year, '2027-05-01', 'PG')).toBe('Whole school 2084');
    expect(whichBell(year, '2027-05-01', '10')).toBe('Whole school 2084');
  });

  it('a school-wide bell (no grades) merges the shifts back too', async () => {
    const { create, byName } = school();
    await create('Morning shift', '2026-07-17', SENIOR, ['05:45', '10:30'], MORNING);
    await create('Day shift', '2026-07-17', JUNIOR, ['11:45', '16:15'], DAY);
    await create('Whole school 2084', '2027-04-14', undefined, ['05:45', '10:30'], MORNING, false, { confirmSupersede: true });
    expect(byName('Morning shift').endDate).toBe('2027-04-13');
    expect(byName('Day shift').endDate).toBe('2027-04-13');
  });

  it('#1749: a school-wide bell that would end the shifts is refused until confirmed, and nothing is written', async () => {
    const { create, byName, ddb } = school();
    await create('Morning shift', '2026-07-17', SENIOR, ['05:45', '10:30'], MORNING);
    await create('Day shift', '2026-07-17', JUNIOR, ['11:45', '16:15'], DAY);
    const writes = ddb.transactWrite.mock.calls.length + ddb.putItem.mock.calls.length;
    const err = await create('Try a preset', '2026-08-01', undefined, ['05:45', '10:30'], MORNING).catch((e) => e);
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toMatchObject({
      code: 'BELL_SUPERSEDES',
      meta: { effectiveDate: '2026-08-01', endDate: '2026-07-31', bellScheduleIds: [byName('Morning shift').bellScheduleId, byName('Day shift').bellScheduleId] },
    });
    expect(ddb.transactWrite.mock.calls.length + ddb.putItem.mock.calls.length).toBe(writes);
    expect(byName('Morning shift').endDate).toBeUndefined();
    expect(byName('Day shift').endDate).toBeUndefined();
  });

  it('#1749: a later school-wide bell replacing only a school-wide bell needs no confirmation (#1733)', async () => {
    const { create, byName } = school();
    await create('Whole school', '2026-04-14', undefined, ['05:45', '10:30'], MORNING, true);
    const next = await create('Whole school winter', '2026-12-15', undefined, ['05:45', '10:30'], MORNING_WINTER);
    expect(byName('Whole school').endDate).toBe('2026-12-14');
    expect(next.isDefault).toBe(true);
  });

  it('#1749: clearing a school-wide bell\'s end date never ends other bells', async () => {
    const { svc, create, byName, rows } = school();
    await create('Whole school', '2026-04-14', undefined, ['05:45', '10:30'], MORNING, true);
    await create('Morning shift', '2026-07-17', SENIOR, ['05:45', '10:30'], MORNING);
    await create('Day shift', '2026-07-17', JUNIOR, ['11:45', '16:15'], DAY);
    // A school-wide bell that started after the shifts and was later ended.
    const base = byName('Whole school');
    const lateId = 'late-bell';
    const lateKey = (base.entityKey as string).replace(base.bellScheduleId as string, lateId);
    rows.set(lateKey, { ...base, entityKey: lateKey, bellScheduleId: lateId, bellScheduleName: 'Whole school late', effectiveDate: '2026-08-01', endDate: '2026-08-31', isDefault: false });
    const reopened = await svc.updateBellSchedule(SCHOOL, lateId, { endDate: null } as never, ctx);
    expect(reopened.endedBellScheduleIds).toBeUndefined();
    expect(byName('Morning shift').endDate).toBeUndefined();
    expect(byName('Day shift').endDate).toBeUndefined();
  });

  it('#1733: a later school-wide bell ends the earlier one and takes over the default flag', async () => {
    const { create, byName } = school();
    await create('Whole school', '2026-04-14', undefined, ['05:45', '10:30'], MORNING, true);
    await create('Morning shift', '2026-07-17', SENIOR, ['05:45', '10:30'], MORNING);
    await create('Day shift', '2026-07-17', JUNIOR, ['11:45', '16:15'], DAY);
    // The split keeps the school-wide default open: it is the fallback the shifts end into.
    expect(byName('Whole school').endDate).toBeUndefined();
    const next = await create('Whole school 2084', '2027-04-14', undefined, ['05:45', '10:30'], MORNING, false, { confirmSupersede: true });
    expect(byName('Whole school').endDate).toBe('2027-04-13');
    expect(byName('Morning shift').endDate).toBe('2027-04-13');
    expect(byName('Day shift').endDate).toBe('2027-04-13');
    expect(byName('Whole school').isDefault).toBe(false);
    expect(byName('Whole school 2084').isDefault).toBe(true);
    expect(next.isDefault).toBe(true);
    expect(next.endedBellScheduleIds).toHaveLength(3);
  });

  it('two bells starting the same day for the same grade are still ambiguous', async () => {
    const { create } = school();
    await create('Morning shift', '2026-07-17', SENIOR, ['05:45', '10:30'], MORNING);
    const err = await create('Other', '2026-07-17', ['4'], ['11:45', '16:15'], DAY).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'BELL_GRADE_CONFLICT' });
  });
});

describe('BellScheduleService.createBellSchedule — blocks (#1763)', () => {
  const base = { bellScheduleName: 'Day', effectiveDate: '2026-04-14' };

  it('an empty block list is BELL_NO_CLASS_PERIOD, not a generic validation failure', async () => {
    const parsed = createBellScheduleSchema.safeParse({ ...base, classPeriods: [] });
    expect(parsed.success).toBe(true);
    const { svc } = build({});
    const err = await svc.createBellSchedule(SCHOOL, parsed.success ? parsed.data : (undefined as never), ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'BELL_NO_CLASS_PERIOD' });
  });

  it('overlapping blocks are a 409 BELL_PERIODS_OVERLAP naming both', async () => {
    const { svc } = build({});
    const dto = createBellScheduleSchema.parse({ ...base, classPeriods: [p(1, '10:00', '10:45'), p(2, '10:30', '11:15')] });
    const err = await svc.createBellSchedule(SCHOOL, dto, ctx).catch((e) => e);
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toMatchObject({ code: 'BELL_PERIODS_OVERLAP', meta: { periods: [{ startTime: '10:00' }, { startTime: '10:30' }] } });
  });
});

describe('a bell update that names the version the page read', () => {
  it('refuses an old version, writing nothing', async () => {
    const { svc, ddb } = build({ row: stored('a', { version: 4 }) });
    await expect(svc.updateBellSchedule(SCHOOL, 'a', { alternateDayName: 'B day', expectedVersion: 3 } as never, ctx))
      .rejects.toMatchObject({ response: { code: 'VERSION_CONFLICT' } });
    expect(ddb.updateItem).not.toHaveBeenCalled();
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('writes on the version read, conditioned on it', async () => {
    const { svc, ddb } = build({ row: stored('a', { version: 4 }) });
    await svc.updateBellSchedule(SCHOOL, 'a', { alternateDayName: 'B day', expectedVersion: 4 } as never, ctx);
    const [, , , , values, condition] = ddb.updateItem.mock.calls[0] as unknown[];
    expect(condition).toBe('#version = :expectedVersion');
    expect(values).toMatchObject({ ':expectedVersion': 4 });
  });
});

describe('moving the default bell raises the version of both rows', () => {
  it('on the cleared row and the new one, so a page read before cannot take the default back', async () => {
    const { svc, ddb } = build({ row: stored('b', { version: 4 }) });
    ddb.query.mockResolvedValue({ items: [stored('a', { isDefault: true, version: 2 })] } as never);
    const out = await svc.setDefaultSchedule(SCHOOL, 'b', ctx);
    const writes = JSON.stringify([ddb.transactWrite.mock.calls, ddb.updateItem.mock.calls]);
    expect(writes).toContain('SET isDefault = :true, updatedAt = :now, updatedBy = :by, version = if_not_exists(version, :v0) + :v1');
    expect(out.version).toBe(5);
  });

  it('a save that also makes it the default is conditioned on the version the claim left', async () => {
    const { svc, ddb } = build({ row: stored('a', { version: 4 }) });
    await svc.updateBellSchedule(SCHOOL, 'a', { isDefault: true, alternateDayName: 'B day', expectedVersion: 4 } as never, ctx);
    expect(ddb.updateItem.mock.calls[0][4]).toMatchObject({ ':expectedVersion': 5 });
  });

  it('a save of the default flag alone answers with the version the claim left', async () => {
    const { svc } = build({ row: stored('a', { version: 4 }) });
    const out = await svc.updateBellSchedule(SCHOOL, 'a', { isDefault: true, expectedVersion: 4 } as never, ctx);
    expect(out.version).toBe(5);
  });
});
