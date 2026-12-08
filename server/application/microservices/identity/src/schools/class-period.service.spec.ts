/**
 * Class periods — the overlap check runs within one period set, so one school
 * can hold a Lower and an Upper bell (or a short Friday) side by side, and the
 * list reads every page rather than the first 50 rows.
 */
import { ConflictException } from '@nestjs/common';
import { createClassPeriodSchema, updateClassPeriodSchema } from '@aibrains/shared-types';
import { ClassPeriodService } from './class-period.service';

const T = 'tenant-1';
const SCHOOL = 'school-1';
const ctx = { tenantId: T, userId: 'admin-1', email: '', role: 'TenantAdmin', jwtToken: 'j' } as never;

const period = (id: string, startTime: string, endTime: string, periodSet?: string, sortOrder = 0) => ({
  tenantId: T, entityKey: `SCHOOL#${SCHOOL}#PERIOD#${id}`, entityType: 'CLASSPERIOD', periodId: id, schoolId: SCHOOL,
  classPeriodName: id, startTime, endTime, durationMinutes: 40, sortOrder, periodType: 'instructional', isAcademic: true,
  ...(periodSet && { periodSet }), createdAt: 'now', updatedAt: 'now',
});

function build(pages: Array<Array<Record<string, unknown>>>, row?: Record<string, unknown>) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    query: jest.fn(async (..._args: unknown[]) => {
      const startKey = _args[7] as { page: number } | undefined;
      const i = startKey?.page ?? 0;
      return { items: pages[i] ?? [], lastEvaluatedKey: i + 1 < pages.length ? Buffer.from(JSON.stringify({ page: i + 1 })).toString('base64') : undefined, hasMore: i + 1 < pages.length };
    }),
    putItem: jest.fn().mockResolvedValue(undefined),
    getItem: jest.fn().mockResolvedValue(row),
    updateItem: jest.fn(async () => ({ ...row })),
  };
  return { svc: new ClassPeriodService(ddb as never, { emit: jest.fn() } as never, { sectionsUsingClassPeriod: jest.fn().mockResolvedValue(0) } as never), ddb };
}

const create = (startTime: string, endTime: string, periodSet?: string) =>
  createClassPeriodSchema.parse({ classPeriodName: 'P1', startTime, endTime, ...(periodSet && { periodSet }) });

describe('ClassPeriodService — period sets', () => {
  it('refuses an overlap within the same set', async () => {
    const { svc, ddb } = build([[period('lower-p1', '10:00', '10:40', 'Lower')]]);
    await expect(svc.createClassPeriod(SCHOOL, create('10:20', '11:00', 'Lower'), ctx)).rejects.toThrow(ConflictException);
    expect(ddb.putItem).not.toHaveBeenCalled();
  });

  it('compares sets case-insensitively', async () => {
    const { svc } = build([[period('lower-p1', '10:00', '10:40', 'Lower')]]);
    await expect(svc.createClassPeriod(SCHOOL, create('10:20', '11:00', 'lower'), ctx)).rejects.toThrow(ConflictException);
  });

  it('accepts the same times in another set, and stores the set', async () => {
    const { svc, ddb } = build([[period('lower-p1', '10:00', '10:40', 'Lower')]]);
    const out = await svc.createClassPeriod(SCHOOL, create('10:00', '10:45', 'Upper'), ctx);
    expect(out.periodSet).toBe('Upper');
    expect((ddb.putItem.mock.calls[0] as unknown[])[1]).toMatchObject({ periodSet: 'Upper' });
  });

  it('keeps one shared set for periods without one, as before', async () => {
    const { svc } = build([[period('p1', '10:00', '10:40')]]);
    await expect(svc.createClassPeriod(SCHOOL, create('10:30', '11:10'), ctx)).rejects.toThrow(ConflictException);
    await expect(svc.createClassPeriod(SCHOOL, create('10:30', '11:10', 'Fri'), ctx)).resolves.toBeDefined();
  });

  it('re-checks the overlap when an update moves a period into another set', async () => {
    const upperP1 = period('upper-p1', '10:00', '10:45', 'Upper');
    const { svc, ddb } = build([[period('lower-p1', '10:00', '10:40', 'Lower'), upperP1]], upperP1);
    await expect(svc.updateClassPeriod(SCHOOL, 'upper-p1', updateClassPeriodSchema.parse({ periodSet: 'Lower' }), ctx)).rejects.toThrow(ConflictException);
    expect(ddb.updateItem).not.toHaveBeenCalled();
  });

  it('a null set on update removes it', async () => {
    const fri = period('fri-p1', '10:00', '10:35', 'Fri');
    const { svc, ddb } = build([[fri]], fri);
    await svc.updateClassPeriod(SCHOOL, 'fri-p1', updateClassPeriodSchema.parse({ periodSet: null }), ctx);
    expect((ddb.updateItem.mock.calls[0] as unknown[])[3]).toContain('REMOVE periodSet');
  });

  it('allows sortOrder up to 60', () => {
    expect(createClassPeriodSchema.parse({ classPeriodName: 'P', startTime: '10:00', endTime: '10:40', sortOrder: 60 }).sortOrder).toBe(60);
    expect(() => createClassPeriodSchema.parse({ classPeriodName: 'P', startTime: '10:00', endTime: '10:40', sortOrder: 61 })).toThrow();
  });
});

describe('ClassPeriodService — listing', () => {
  it('reads every page and sorts by sortOrder', async () => {
    const { svc, ddb } = build([
      [period('b', '11:00', '11:40', undefined, 2)],
      [period('a', '10:00', '10:40', undefined, 1)],
    ]);
    const out = await svc.listClassPeriods(SCHOOL, ctx);
    expect(ddb.query).toHaveBeenCalledTimes(2);
    expect(out.items.map((p) => p.periodId)).toEqual(['a', 'b']);
    expect(out.hasMore).toBe(false);
  });

  it('the overlap check sees a period on a later page', async () => {
    const { svc } = build([[], [period('late', '10:00', '10:40')]]);
    await expect(svc.createClassPeriod(SCHOOL, create('10:10', '10:50'), ctx)).rejects.toThrow(ConflictException);
  });
});
