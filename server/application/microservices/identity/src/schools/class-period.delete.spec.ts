/**
 * R4B-11 / #1627 items 8, 11 — a class period a live section meets in is not
 * deleted (409 CLASS_PERIOD_IN_USE with the count); period writes are audited.
 */
import { ConflictException } from '@nestjs/common';
import { createClassPeriodSchema } from '@aibrains/shared-types';
import { ClassPeriodService } from './class-period.service';
import { usesClassPeriod } from '../common/services/academics-section-usage-reader.service';

const ctx = { tenantId: 't', userId: 'u', email: '', globalRole: 'TenantAdmin', jwtToken: 'j' } as never;
const row = {
  tenantId: 't', entityKey: 'SCHOOL#s#PERIOD#p1', entityType: 'CLASSPERIOD', periodId: 'p1', schoolId: 's', classPeriodName: 'P1',
  startTime: '10:00', endTime: '10:45', durationMinutes: 45, sortOrder: 1, periodType: 'instructional', isAcademic: true,
};

function build(count: number | null) {
  const ddb = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn().mockResolvedValue(row),
    deleteItem: jest.fn().mockResolvedValue(undefined),
    putItem: jest.fn().mockResolvedValue(undefined),
    updateItem: jest.fn().mockResolvedValue({ ...row, classPeriodName: 'P1b' }),
    query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const audit = { emit: jest.fn().mockResolvedValue(undefined) };
  const usage = { sectionsUsingClassPeriod: jest.fn().mockResolvedValue(count) };
  return { svc: new ClassPeriodService(ddb as never, audit as never, usage as never), ddb, audit, usage };
}

describe('ClassPeriodService.deleteClassPeriod', () => {
  it('409 CLASS_PERIOD_IN_USE with the number of sections', async () => {
    const { svc, ddb, usage } = build(3);
    const err = await svc.deleteClassPeriod('s', 'p1', ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'CLASS_PERIOD_IN_USE', sectionCount: 3 });
    expect(usage.sectionsUsingClassPeriod).toHaveBeenCalledWith('t', 's', 'p1', expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/));
    expect(ddb.deleteItem).not.toHaveBeenCalled();
  });

  it('refuses with a null count when the check could not finish', async () => {
    const { svc, ddb } = build(null);
    const err = await svc.deleteClassPeriod('s', 'p1', ctx).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'CLASS_PERIOD_IN_USE', sectionCount: null });
    expect(ddb.deleteItem).not.toHaveBeenCalled();
  });

  it('deletes an unused period and audits it', async () => {
    const { svc, ddb, audit } = build(0);
    await svc.deleteClassPeriod('s', 'p1', ctx);
    expect(ddb.deleteItem).toHaveBeenCalled();
    expect(audit.emit).toHaveBeenCalledWith(ctx, expect.objectContaining({ targetEntity: 'CLASS_PERIOD', targetEntityId: 'p1', action: 'delete' }));
  });
});

describe('ClassPeriodService create/update audit', () => {
  it('names the fields, never their values', async () => {
    const { svc, audit } = build(0);
    await svc.createClassPeriod('s', createClassPeriodSchema.parse({ classPeriodName: 'P9', startTime: '13:00', endTime: '13:45' }), ctx);
    await svc.updateClassPeriod('s', 'p1', { classPeriodName: 'P1b' }, ctx);
    const [created, updated] = audit.emit.mock.calls.map((c) => c[1]);
    expect(created).toMatchObject({ targetEntity: 'CLASS_PERIOD', action: 'create' });
    expect(created.changes.every((c: { oldValue: unknown; newValue: unknown }) => c.oldValue === null && c.newValue === null)).toBe(true);
    expect(updated).toMatchObject({ action: 'update', changes: [{ field: 'classPeriodName', oldValue: null, newValue: null }] });
  });
});

describe('usesClassPeriod', () => {
  const today = '2026-08-01';
  it.each([
    ['the legacy single period', { classPeriodId: 'p1' }, true],
    ['a weekly meeting', { meetings: [{ dayOfWeek: 1, classPeriodId: 'p1' }] }, true],
    ['a timetable still in effect', { meetings: [], meetingHistory: [{ meetings: [{ classPeriodId: 'p1' }], endDate: '2026-08-10' }] }, true],
    ['a timetable that ended', { meetings: [], meetingHistory: [{ meetings: [{ classPeriodId: 'p1' }], endDate: '2026-07-31' }] }, false],
    ['a closed section', { status: 'closed', classPeriodId: 'p1' }, false],
    ['a soft-deleted section', { isActive: false, meetings: [{ classPeriodId: 'p1' }] }, false],
    ['another period', { meetings: [{ classPeriodId: 'p2' }] }, false],
  ])('%s → %s', (_label, section, expected) => {
    expect(usesClassPeriod(section as never, 'p1', today)).toBe(expected);
  });
});
