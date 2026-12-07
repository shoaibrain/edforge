import {
  employmentHistoryResponseSchema,
  staffLifecycleEffectSchema,
  staffLifecyclePlanSchema,
  staffLifecycleQuerySchema,
  staffLifecycleResultSchema,
  staffResponseSchema,
  staffScheduledChangeResponseSchema,
  staffScheduledChangeSchema,
} from '../../index';

describe('Platform Core S6 contracts (CORE-6.B00)', () => {
  const plan = {
    staffId: 'staff-1',
    from: 'active',
    to: 'terminated',
    effectiveDate: '2026-12-01',
    scheduled: true,
    effects: [
      { kind: 'end_assignment', schoolId: 's1', role: 'Teacher', endDate: '2026-12-01' },
      { kind: 'remove_staff_grant', schoolId: 's1', role: 'Teacher' },
      { kind: 'keep_grant', schoolId: 's1', role: 'Parent', source: 'guardian' },
      { kind: 'end_sessions' },
      { kind: 'disable_login', deferred: true },
    ],
  };

  it('an effect plan parses, and an unknown effect or a bad date does not', () => {
    expect(staffLifecyclePlanSchema.parse(plan).effects).toHaveLength(5);
    expect(staffLifecycleEffectSchema.safeParse({ kind: 'delete_everything' }).success).toBe(false);
    expect(staffLifecyclePlanSchema.safeParse({ ...plan, effectiveDate: '01/12/2026' }).success).toBe(false);
    expect(staffLifecyclePlanSchema.safeParse({ ...plan, to: 'fired' }).success).toBe(false);
  });

  it('a result carries the outcome; scheduled carries the scheduled id', () => {
    expect(staffLifecycleResultSchema.parse({ outcome: 'scheduled', plan, scheduledId: 'sch-1' })).toMatchObject({ outcome: 'scheduled', scheduledId: 'sch-1' });
    expect(staffLifecycleResultSchema.safeParse({ outcome: 'done', plan }).success).toBe(false);
  });

  it('a scheduled change reads back with its due time, or as null when none is pending (#1555)', () => {
    const item = {
      scheduledId: 'lifecycle-staff-1', employmentStatus: 'terminated', effectiveDate: '2026-12-01', reason: 'contract ended',
      createdAt: '2026-11-17T10:00:00.000Z', dueAt: '2026-11-30T18:15:00.000Z',
    };
    expect(staffScheduledChangeResponseSchema.parse({ item })).toEqual({ item });
    expect(staffScheduledChangeResponseSchema.parse({ item: null })).toEqual({ item: null });
    expect(staffScheduledChangeSchema.parse({ ...item, reason: undefined }).reason).toBeUndefined();
    expect(staffScheduledChangeResponseSchema.safeParse({}).success).toBe(false);
    expect(staffScheduledChangeSchema.safeParse({ ...item, employmentStatus: 'fired' }).success).toBe(false);
    expect(staffScheduledChangeSchema.safeParse({ ...item, dueAt: '2026-12-01' }).success).toBe(false);
  });

  it('dryRun is true only for the string true', () => {
    expect(staffLifecycleQuerySchema.parse({ dryRun: 'true' }).dryRun).toBe(true);
    expect(staffLifecycleQuerySchema.parse({ dryRun: 'false' }).dryRun).toBe(false);
    expect(staffLifecycleQuerySchema.parse({}).dryRun).toBe(false);
    expect(staffLifecycleQuerySchema.safeParse({ dryRun: 'yes' }).success).toBe(false);
  });

  it('history rows may carry the effects and when a scheduled transition ran; old rows still parse', () => {
    const row = {
      historyId: '11111111-1111-4111-8111-111111111111', staffId: '22222222-2222-4222-8222-222222222222',
      previousStatus: 'active', newStatus: 'terminated', effectiveDate: '2026-12-01', createdAt: '2026-11-17T00:00:00.000Z',
    };
    expect(employmentHistoryResponseSchema.parse(row).effects).toBeUndefined();
    expect(employmentHistoryResponseSchema.parse({ ...row, effects: plan.effects, executedAt: '2026-12-01T00:05:00.000Z' }).effects).toHaveLength(5);
  });

  it('the staff response may carry archivedAt', () => {
    expect(Object.keys(staffResponseSchema.shape)).toContain('archivedAt');
  });
});
