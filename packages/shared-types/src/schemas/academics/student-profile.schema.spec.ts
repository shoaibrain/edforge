import { studentProfileResponseSchema } from './student.schema';

describe('studentProfileResponseSchema attendanceSummary', () => {
  const summary = { totalDays: 0, present: 0, absent: 0, late: 0, excused: 0 };
  const shape = studentProfileResponseSchema.shape.attendanceSummary;

  it('accepts a null attendance rate when no day is marked', () => {
    expect(shape.safeParse({ ...summary, attendanceRate: null }).success).toBe(true);
  });

  it('still bounds a numeric rate to 0..100', () => {
    expect(shape.safeParse({ ...summary, totalDays: 10, present: 9, attendanceRate: 90 }).success).toBe(true);
    expect(shape.safeParse({ ...summary, attendanceRate: 101 }).success).toBe(false);
  });
});
