import { ConflictException, NotFoundException } from '@nestjs/common';
import { AcademicYearsService } from './academic-years.service';
import { RequestContext, GlobalRole } from '../common/entities/base.entity';
import type { AcademicsTermUsageReaderService, TermUsage } from '../common/services/academics-term-usage-reader.service';

const context: RequestContext = {
  userId: 'user-1',
  tenantId: 'tenant-1',
  email: 'admin@example.test',
  globalRole: 'TenantAdmin' as GlobalRole,
  jwtToken: 'jwt',
};

const TERM_KEY = 'SCHOOL#school-1#YEAR#year-1#TERM#term-1';
const YEAR_KEY = 'SCHOOL#school-1#YEAR#year-1';

function term(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: 'tenant-1',
    entityKey: TERM_KEY,
    entityType: 'TERM',
    termId: 'term-1',
    yearId: 'year-1',
    schoolId: 'school-1',
    name: 'Term 1',
    termType: 'semester',
    sequence: 1,
    startDate: '2026-04-15',
    endDate: '2026-09-30',
    isActive: true,
    ...overrides,
  };
}

function year(status = 'active') {
  return {
    tenantId: 'tenant-1',
    entityKey: YEAR_KEY,
    entityType: 'ACADEMIC_YEAR',
    schoolId: 'school-1',
    yearId: 'year-1',
    name: 'AY 1',
    startDate: '2026-04-15',
    endDate: '2027-04-13',
    status,
    isCurrent: true,
    calendarType: 'semester',
  };
}

function setup(opts: { period?: any; yearStatus?: string; usage?: TermUsage; reader?: boolean } = {}) {
  const rows: Record<string, any> = {
    [TERM_KEY]: 'period' in opts ? opts.period : term(),
    [YEAR_KEY]: year(opts.yearStatus),
  };
  const db: any = {
    getClient: jest.fn().mockResolvedValue({}),
    getItem: jest.fn(async (_c: unknown, _t: string, key: string) => rows[key] ?? null),
    updateItem: jest.fn().mockResolvedValue({}),
    query: jest.fn().mockResolvedValue({ items: [], hasMore: false }),
  };
  const audited: any = { emit: jest.fn().mockResolvedValue(undefined) };
  const reader = {
    termUsage: jest.fn().mockResolvedValue(opts.usage ?? { exams: false, grades: false, verified: true }),
  } as unknown as jest.Mocked<AcademicsTermUsageReaderService>;
  const service = new AcademicYearsService(db, audited, undefined, opts.reader === false ? undefined : reader);
  const sync = jest.spyOn(service as any, 'syncExamWindowEvents').mockResolvedValue({ added: 0, removed: 0, skipped: 0, updated: 0 });
  return { service, db, audited, reader, sync };
}

async function conflictBody(p: Promise<unknown>) {
  const err = await p.catch((e) => e);
  expect(err).toBeInstanceOf(ConflictException);
  return (err as ConflictException).getResponse() as Record<string, any>;
}

describe('AcademicYearsService.deleteGradingPeriod', () => {
  it('marks an unused period deleted, conditionally, and audits it', async () => {
    const { service, db, audited, reader, sync } = setup();
    await service.deleteGradingPeriod('school-1', 'year-1', 'term-1', context);

    expect(reader.termUsage).toHaveBeenCalledWith('tenant-1', 'school-1', 'term-1');
    expect(db.updateItem).toHaveBeenCalledWith(
      {},
      'tenant-1',
      TERM_KEY,
      expect.stringContaining('isActive = :false, deletedAt = :now, deletedBy = :by'),
      expect.objectContaining({ ':false': false, ':by': 'user-1' }),
      'attribute_exists(entityKey) AND attribute_not_exists(deletedAt)',
    );
    expect(audited.emit).toHaveBeenCalledWith(context, expect.objectContaining({
      targetEntity: 'GRADING_PERIOD',
      targetEntityId: 'term-1',
      action: 'delete',
    }));
    expect(sync).not.toHaveBeenCalled();
  });

  it('clears the exam-window calendar events of a period that had one', async () => {
    const { service, sync } = setup({ period: term({ examStartDate: '2026-09-01', examEndDate: '2026-09-10' }) });
    await service.deleteGradingPeriod('school-1', 'year-1', 'term-1', context);
    expect(sync).toHaveBeenCalledWith(
      'school-1', 'year-1', 'term-1', 'Term 1', '2026-09-01', '2026-09-10', undefined, undefined, context,
    );
  });

  it.each([
    ['missing', null],
    ['already deleted', term({ isActive: false, deletedAt: '2026-10-01T00:00:00.000Z' })],
  ])('404 when the period is %s', async (_label, period) => {
    const { service, db, reader } = setup({ period });
    await expect(service.deleteGradingPeriod('school-1', 'year-1', 'term-1', context)).rejects.toBeInstanceOf(NotFoundException);
    expect(reader.termUsage).not.toHaveBeenCalled();
    expect(db.updateItem).not.toHaveBeenCalled();
  });

  it('404 when a concurrent delete wins the conditional write', async () => {
    const { service, db } = setup();
    db.updateItem.mockRejectedValueOnce(Object.assign(new Error('cond'), { name: 'ConditionalCheckFailedException' }));
    await expect(service.deleteGradingPeriod('school-1', 'year-1', 'term-1', context)).rejects.toBeInstanceOf(NotFoundException);
  });

  it.each(['completed', 'archived'])('409 ACADEMIC_YEAR_CLOSED in a %s year', async (status) => {
    const { service, db, reader } = setup({ yearStatus: status });
    const body = await conflictBody(service.deleteGradingPeriod('school-1', 'year-1', 'term-1', context));
    expect(body.errorCode).toBe('ACADEMIC_YEAR_CLOSED');
    expect(reader.termUsage).not.toHaveBeenCalled();
    expect(db.updateItem).not.toHaveBeenCalled();
  });

  it.each([
    ['exams', { exams: true, grades: false, verified: true }],
    ['marks', { exams: false, grades: true, verified: true }],
    ['an unfinished gradebook scan', { exams: false, grades: false, verified: false }],
  ])('409 GRADING_PERIOD_IN_USE with %s', async (_label, usage) => {
    const { service, db, audited } = setup({ usage });
    const body = await conflictBody(service.deleteGradingPeriod('school-1', 'year-1', 'term-1', context));
    expect(body.errorCode).toBe('GRADING_PERIOD_IN_USE');
    expect(body.meta).toEqual(usage);
    expect(db.updateItem).not.toHaveBeenCalled();
    expect(audited.emit).not.toHaveBeenCalled();
  });

  it('refuses rather than deletes when the reader is not provided', async () => {
    const { service, db } = setup({ reader: false });
    await expect(service.deleteGradingPeriod('school-1', 'year-1', 'term-1', context)).rejects.toThrow('not provided');
    expect(db.updateItem).not.toHaveBeenCalled();
  });
});

describe('deleted grading periods stay out of reads and writes', () => {
  const deleted = term({ termId: 'term-2', sequence: 2, isActive: false, deletedAt: '2026-10-01T00:00:00.000Z' });
  const retired = term({ termId: 'term-3', sequence: 3, isActive: false });

  it('listGradingPeriods never returns a deleted period, even with includeInactive', async () => {
    const { service, db } = setup();
    db.query.mockResolvedValue({ items: [term(), deleted, retired], hasMore: false });
    const all = await service.listGradingPeriods('school-1', 'year-1', context, true);
    expect(all.items.map((p) => p.termId)).toEqual(['term-1', 'term-3']);
    const active = await service.listGradingPeriods('school-1', 'year-1', context);
    expect(active.items.map((p) => p.termId)).toEqual(['term-1']);
  });

  it('updateGradingPeriod 404s on a deleted period, so it cannot be reactivated', async () => {
    const { service, db } = setup({ period: term({ isActive: false, deletedAt: '2026-10-01T00:00:00.000Z' }) });
    await expect(
      service.updateGradingPeriod('school-1', 'year-1', 'term-1', { isActive: true } as any, context),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(db.updateItem).not.toHaveBeenCalled();
  });
});
