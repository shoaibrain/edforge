import { chronicAbsenceResponseSchema } from './attendance.schema';

describe('chronicAbsenceResponseSchema', () => {
  const base = { items: [], total: 0, tooNewCount: 0, chronicThresholdPct: 90, minimumRecordedDays: 10, hasMore: false };

  it('accepts a response without schoolDays', () => {
    expect(chronicAbsenceResponseSchema.safeParse(base).success).toBe(true);
  });

  it('accepts schoolDays as a count or null', () => {
    expect(chronicAbsenceResponseSchema.parse({ ...base, schoolDays: 21 }).schoolDays).toBe(21);
    expect(chronicAbsenceResponseSchema.parse({ ...base, schoolDays: null }).schoolDays).toBeNull();
  });

  it('rejects a negative or fractional schoolDays', () => {
    expect(chronicAbsenceResponseSchema.safeParse({ ...base, schoolDays: -1 }).success).toBe(false);
    expect(chronicAbsenceResponseSchema.safeParse({ ...base, schoolDays: 2.5 }).success).toBe(false);
  });
});
