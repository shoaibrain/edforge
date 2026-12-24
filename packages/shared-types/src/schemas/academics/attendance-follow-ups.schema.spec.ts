import { attendanceFollowUpsResponseSchema } from './attendance-follow-ups.schema';

describe('attendanceFollowUpsResponseSchema', () => {
  const sources = { absences: 'available', referrals: 'not_recorded', selfRequests: 'not_recorded' } as const;
  const base = { schoolId: 's1', date: '2026-12-21', schoolDays: ['2026-12-18', '2026-12-21'], items: [], total: 0, hasMore: false, sources };
  const item = { studentId: 'st1', studentName: 'Avery Lane', gradeLevel: '7', reason: 'absent_no_note', absentDates: ['2026-12-21'], since: '2026-12-21', absentToday: true };

  it('accepts an empty list and a list with an item', () => {
    expect(attendanceFollowUpsResponseSchema.safeParse(base).success).toBe(true);
    expect(attendanceFollowUpsResponseSchema.safeParse({ ...base, items: [item], total: 1, partial: true, lastEvaluatedKey: 'k' }).success).toBe(true);
  });

  it('accepts a null since and an item without a grade level', () => {
    const noGrade = { ...item, gradeLevel: undefined, since: null };
    expect(attendanceFollowUpsResponseSchema.safeParse({ ...base, items: [noGrade], total: 1 }).success).toBe(true);
  });

  it('rejects an unknown reason, a partial of false and a recorded referral source', () => {
    expect(attendanceFollowUpsResponseSchema.safeParse({ ...base, items: [{ ...item, reason: 'late' }] }).success).toBe(false);
    expect(attendanceFollowUpsResponseSchema.safeParse({ ...base, partial: false }).success).toBe(false);
    expect(attendanceFollowUpsResponseSchema.safeParse({ ...base, sources: { ...sources, referrals: 'available' } }).success).toBe(false);
  });
});
