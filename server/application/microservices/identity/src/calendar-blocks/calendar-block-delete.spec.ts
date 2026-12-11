import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';
import { CalendarBlockService, restoredCalendarDate } from './calendar-block.service';
import { AuditedWriteService } from '../common/services/audited-write.service';
import { CalendarBlockKeyBuilder } from '../common/entities/calendar-block.entity';
import { createCalendarDateEntity } from '../common/entities/calendar-date.entity';
import type { RequestContext, GlobalRole } from '../common/entities/base.entity';

const TENANT = 'tenant-1';
const SCHOOL = 'school-1';
const YEAR = 'ay-2083';
const BLOCK = 'block-1';
const ctx: RequestContext = { tenantId: TENANT, userId: 'admin-1', email: 'a@example.edu', globalRole: 'TenantAdmin' as GlobalRole, jwtToken: 'jwt' };

const block = {
  blockId: BLOCK, schoolId: SCHOOL, academicYearId: YEAR, blockName: 'Break', blockDescriptor: 'school_vacation',
  startDate: '2026-12-18', endDate: '2026-12-20', childEventType: 'break',
};

function child(date: string, extra: Record<string, unknown> = {}) {
  return createCalendarDateEntity(TENANT, SCHOOL, {
    date, academicYearId: YEAR, calendarEvents: [{ eventType: 'break', description: 'Break', isAllDay: true }],
    isInstructionalDay: false, isHoliday: false, isWeekend: false, dayOfWeek: 'friday',
    blockId: BLOCK, blockName: 'Break', blockDescriptor: 'school_vacation',
    createdAt: 't', createdBy: 'admin-1', updatedAt: 't', updatedBy: 'admin-1', version: 1, ...extra,
  } as any);
}

function setup(opts: { ay?: any; children?: any[]; block?: any } = {}) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockImplementation((_c: unknown, _t: string, key: string) => {
      if (key === CalendarBlockKeyBuilder.calendarBlock(SCHOOL, BLOCK)) return Promise.resolve(opts.block === undefined ? block : opts.block);
      if (key.endsWith('#CONFIG')) return Promise.resolve({ schoolDays: [0, 1, 2, 3, 4, 5] }); // Sun–Fri
      return Promise.resolve(null);
    }),
    queryGSI: jest.fn().mockResolvedValue({ items: opts.children ?? [child('2026-12-18'), child('2026-12-19'), child('2026-12-20')], hasMore: false }),
    batchWriteItems: jest.fn().mockResolvedValue(undefined),
    putItem: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    getTableName: jest.fn().mockReturnValue('t'),
  };
  const ay = opts.ay ?? { listGradingPeriods: jest.fn().mockResolvedValue({ items: [] }), resyncTermExamWindow: jest.fn() };
  const service = new CalendarBlockService(ddb as any, new AuditedWriteService(ddb as any), ay);
  const writes = () => ddb.batchWriteItems.mock.calls.flatMap((c: any[]) => c[1]);
  return { ddb, ay, service, writes };
}

describe('deleting a calendar block gives its dates back', () => {
  it('puts each child date back as a plain SYSTEM day of the school week and deletes only the block row', async () => {
    const { service, writes } = setup();
    const res = await service.deleteBlock(SCHOOL, BLOCK, ctx);

    expect(res).toEqual({ deletedChildren: 3 });
    const puts = writes().filter((w: any) => w.PutRequest).map((w: any) => w.PutRequest.Item);
    const deletes = writes().filter((w: any) => w.DeleteRequest).map((w: any) => w.DeleteRequest.Key.entityKey);
    expect(deletes).toEqual([CalendarBlockKeyBuilder.calendarBlock(SCHOOL, BLOCK)]);
    expect(puts.map((p: any) => p.date)).toEqual(['2026-12-18', '2026-12-19', '2026-12-20']);

    const fri = puts.find((p: any) => p.date === '2026-12-18');
    expect(fri).toMatchObject({
      academicYearId: YEAR, isInstructionalDay: true, isWeekend: false, isHoliday: false,
      calendarEvents: [{ eventType: 'instructional_day', isAllDay: true }], createdBy: 'SYSTEM', updatedBy: 'SYSTEM',
    });
    const sat = puts.find((p: any) => p.date === '2026-12-19');
    expect(sat).toMatchObject({ isInstructionalDay: false, isWeekend: true, calendarEvents: [{ eventType: 'non_instructional_day', description: 'Weekend', isAllDay: true }] });
    for (const p of puts) {
      expect(p.blockId).toBeUndefined();
      expect(p.gsi9pk).toBeUndefined();
      expect(p.entityKey).toBe(child(p.date).entityKey);
    }
  });

  it('ignores a GSI row that names another block', async () => {
    const { service, writes } = setup({ children: [child('2026-12-18'), child('2026-12-20', { blockId: 'other' })] });
    await service.deleteBlock(SCHOOL, BLOCK, ctx);
    expect(writes().filter((w: any) => w.PutRequest).map((w: any) => w.PutRequest.Item.date)).toEqual(['2026-12-18']);
  });

  it('re-syncs the exam window of a term whose exam dates overlap the block, and only that term', async () => {
    const ay = {
      listGradingPeriods: jest.fn().mockResolvedValue({ items: [
        { termId: 't1', name: 'First Term', examStartDate: '2026-12-17', examEndDate: '2026-12-25' },
        { termId: 't2', name: 'Second Term', examStartDate: '2027-03-01', examEndDate: '2027-03-10' },
        { termId: 't3', name: 'No exams' },
      ] }),
      resyncTermExamWindow: jest.fn().mockResolvedValue({ added: 3, removed: 0, skipped: 0, updated: 0 }),
    };
    const { service } = setup({ ay });
    await service.deleteBlock(SCHOOL, BLOCK, ctx);
    expect(ay.resyncTermExamWindow).toHaveBeenCalledTimes(1);
    expect(ay.resyncTermExamWindow).toHaveBeenCalledWith(SCHOOL, YEAR, { termId: 't1', name: 'First Term', examStartDate: '2026-12-17', examEndDate: '2026-12-25' }, ctx);
  });

  it('still deletes the block when the exam re-sync fails', async () => {
    const ay = { listGradingPeriods: jest.fn().mockRejectedValue(new Error('boom')), resyncTermExamWindow: jest.fn() };
    const { service, writes } = setup({ ay });
    await expect(service.deleteBlock(SCHOOL, BLOCK, ctx)).resolves.toEqual({ deletedChildren: 3 });
    expect(writes().some((w: any) => w.DeleteRequest)).toBe(true);
  });

  it('404s an unknown block and writes nothing', async () => {
    const { service, ddb } = setup({ block: null });
    await expect(service.deleteBlock(SCHOOL, BLOCK, ctx)).rejects.toBeInstanceOf(NotFoundException);
    expect(ddb.batchWriteItems).not.toHaveBeenCalled();
  });

  it('restoredCalendarDate keeps the calendar id and day of week', () => {
    const row = restoredCalendarDate(TENANT, SCHOOL, child('2026-12-20', { calendarId: 'cal-1' }) as any, ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday'], 'now');
    expect(row).toMatchObject({ calendarId: 'cal-1', dayOfWeek: 'sunday', isInstructionalDay: true, createdAt: 'now', version: 1 });
  });
});
