import 'reflect-metadata';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { CalendarBlockService } from './calendar-block.service';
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
  blockId: BLOCK, schoolId: SCHOOL, academicYearId: YEAR, blockName: 'Dashain', blockDescriptor: 'public_holiday',
  startDate: '2026-12-21', endDate: '2026-12-23', childEventType: 'holiday', childDateCount: 3,
  createdAt: 't', createdBy: 'admin-1', updatedAt: 't', updatedBy: 'admin-1', version: 4,
};

function day(date: string, extra: Record<string, unknown> = {}) {
  return createCalendarDateEntity(TENANT, SCHOOL, {
    date, academicYearId: YEAR, calendarEvents: [{ eventType: 'holiday', description: 'Dashain', isAllDay: true }],
    isInstructionalDay: false, isHoliday: true, isWeekend: false, dayOfWeek: 'monday',
    blockId: BLOCK, blockName: 'Dashain', blockDescriptor: 'public_holiday',
    createdAt: 't', createdBy: 'admin-1', updatedAt: 't', updatedBy: 'admin-1', version: 1, ...extra,
  } as any);
}

function setup(opts: { yearRows?: any[]; txError?: unknown } = {}) {
  const own = [day('2026-12-21'), day('2026-12-22'), day('2026-12-23')];
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockImplementation((_c: unknown, _t: string, key: string) => {
      if (key === CalendarBlockKeyBuilder.calendarBlock(SCHOOL, BLOCK)) return Promise.resolve(block);
      if (key.endsWith('#CONFIG')) return Promise.resolve({ schoolDays: [0, 1, 2, 3, 4, 5] });
      return Promise.resolve(null);
    }),
    queryGSI: jest.fn().mockImplementation((_c: unknown, index: string) =>
      Promise.resolve({ items: index === 'GSI9' ? own : [...own, ...(opts.yearRows ?? [])], hasMore: false })),
    transactWrite: jest.fn().mockImplementation(() => (opts.txError ? Promise.reject(opts.txError) : Promise.resolve())),
    batchWriteItems: jest.fn(),
    updateItem: jest.fn(),
    putItem: jest.fn(),
    query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
    getTableName: jest.fn().mockReturnValue('t'),
  };
  const ay = {
    getAcademicYear: jest.fn().mockResolvedValue({ startDate: '2026-04-01', endDate: '2027-03-31' }),
    listGradingPeriods: jest.fn().mockResolvedValue({ items: [] }),
    resyncTermExamWindow: jest.fn(),
  };
  const service = new CalendarBlockService(ddb as any, new AuditedWriteService(ddb as any), ay as any);
  const items = () => (ddb.transactWrite.mock.calls[0]?.[1] ?? []) as any[];
  return { ddb, service, items };
}

describe('PATCH a calendar block with new dates or event type (#1764)', () => {
  it('lengthens a block in one transaction: block row, every day row, nothing deleted', async () => {
    const { service, ddb, items } = setup();
    const res = await service.updateBlock(SCHOOL, BLOCK, { endDate: '2026-12-25', expectedVersion: 4 }, ctx);

    expect(ddb.transactWrite).toHaveBeenCalledTimes(1);
    expect(ddb.batchWriteItems).not.toHaveBeenCalled();
    expect(items().some((i) => i.Delete)).toBe(false);
    expect(items()[0].Put).toMatchObject({ Item: { endDate: '2026-12-25', version: 5, childDateCount: 5 } });
    expect(items().slice(1).map((i) => i.Put.Item.date)).toEqual(['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25']);
    expect(res).toMatchObject({ endDate: '2026-12-25', childDateCount: 5, version: 5 });
  });

  it('shortening gives the dropped day back as a plain SYSTEM day', async () => {
    const { service, items } = setup();
    await service.updateBlock(SCHOOL, BLOCK, { endDate: '2026-12-22' }, ctx);
    const dropped = items().map((i) => i.Put.Item).find((r) => r.date === '2026-12-23');
    expect(dropped).toMatchObject({ createdBy: 'SYSTEM', calendarEvents: [{ eventType: 'instructional_day' }] });
    expect(dropped.blockId).toBeUndefined();
  });

  it('changing the event type on the same days rewrites the rows, treating its own rows as replaceable', async () => {
    const { service, items } = setup();
    await service.updateBlock(SCHOOL, BLOCK, { childEventType: 'break' }, ctx);
    expect(items()).toHaveLength(4);
    expect(items()[1].Put.Item).toMatchObject({ isHoliday: false, calendarEvents: [{ eventType: 'break' }] });
  });

  it('still refuses a day held by another operator row, and writes nothing', async () => {
    const other = day('2026-12-24', { blockId: 'other-block', createdBy: 'op-2', updatedBy: 'op-2' });
    const { service, ddb } = setup({ yearRows: [other] });
    await expect(service.updateBlock(SCHOOL, BLOCK, { endDate: '2026-12-25' }, ctx)).rejects.toMatchObject({
      response: { errorCode: 'BLOCK_CONFLICTS_OPERATOR_DATES', details: { conflictingDates: ['2026-12-24'] } },
    });
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('refuses a stale expectedVersion before anything is read or written', async () => {
    const { service, ddb } = setup();
    await expect(service.updateBlock(SCHOOL, BLOCK, { endDate: '2026-12-25', expectedVersion: 3 }, ctx)).rejects.toMatchObject({
      response: { errorCode: 'BLOCK_VERSION_CONFLICT', details: { currentVersion: 4 } },
    });
    expect(ddb.transactWrite).not.toHaveBeenCalled();
  });

  it('a transaction cancelled by a concurrent change is a version conflict and leaves the old block', async () => {
    const { service } = setup({ txError: Object.assign(new Error('x'), { name: 'TransactionCanceledException' }) });
    await expect(service.updateBlock(SCHOOL, BLOCK, { endDate: '2026-12-25' }, ctx)).rejects.toBeInstanceOf(ConflictException);
  });

  it('refuses a range outside the year and a sub-event that falls out of the new range', async () => {
    const { service } = setup();
    await expect(service.updateBlock(SCHOOL, BLOCK, { startDate: '2026-03-30', endDate: '2026-04-02' }, ctx)).rejects.toMatchObject({ response: { errorCode: 'BLOCK_OUTSIDE_AY_RANGE' } });
    await expect(service.updateBlock(SCHOOL, BLOCK, { endDate: '2026-12-22', subEvents: [{ date: '2026-12-23', name: 'Tika' }] }, ctx))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('a name-only PATCH keeps the old path: no transaction, no day rows touched', async () => {
    const { service, ddb } = setup();
    ddb.updateItem.mockResolvedValue({ ...block, blockName: 'Tihar' });
    await service.updateBlock(SCHOOL, BLOCK, { blockName: 'Tihar' }, ctx);
    expect(ddb.transactWrite).not.toHaveBeenCalled();
    expect(ddb.updateItem).toHaveBeenCalled();
  });
});
