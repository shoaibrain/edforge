/**
 * The chronic report counts the school days of its range from the school
 * calendar (#873), without changing how rates are computed.
 */
import { describe, expect, it, jest } from '@jest/globals';
import { chronicAbsenceResponseSchema, PLATFORM_ATTENDANCE_COUNTING_POLICY } from '@aibrains/shared-types';
import { AttendanceService } from './attendance.service';

const ctx = { tenantId: 'ten-1', userId: 'u-1', jwtToken: 'jwt' } as any;
const days = Array.from({ length: 10 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`);

function build(calendar?: { range: jest.Mock<any> }) {
  const svc = new AttendanceService(
    { getClient: jest.fn<any>().mockResolvedValue({}) } as never, {} as never, {} as never, {} as never, undefined, calendar as never,
  ) as any;
  svc.countingPolicy = jest.fn<any>().mockResolvedValue(PLATFORM_ATTENDANCE_COUNTING_POLICY);
  svc.yearEnrollments = jest.fn<any>().mockResolvedValue(new Map([['stu-1', '5'], ['stu-2', '5']]));
  svc.schoolDayRecords = jest.fn<any>().mockResolvedValue({
    byStudent: new Map([
      ['stu-1', days.map((date, i) => ({ studentId: 'stu-1', date, status: i < 5 ? 'absent' : 'present' }))],
      ['stu-2', days.map((date) => ({ studentId: 'stu-2', date, status: 'present' }))],
    ]),
    partial: false,
  });
  svc.resolveStudentNames = jest.fn<any>().mockResolvedValue(new Map([['stu-1', 'Student One']]));
  return svc;
}

const run = (svc: any) => svc.getChronicAbsence('sch-1', 'ay-1', '2026-11-01', '2026-11-30', ctx, { limit: 20, offset: 0 });

describe('GET /academics/attendance/chronic — schoolDays', () => {
  it('is the calendar\'s instructional days over startDate..endDate', async () => {
    const range = jest.fn<any>().mockResolvedValue({ instructionalDays: 21, days: [] });
    const out = await run(build({ range }));
    expect(out.schoolDays).toBe(21);
    expect(range).toHaveBeenCalledWith('sch-1', { academicYearId: 'ay-1', from: '2026-11-01', to: '2026-11-30' }, ctx);
    expect(chronicAbsenceResponseSchema.parse(out)).toEqual(out);
  });

  it('is null when the calendar cannot be read, and the rates are the same either way', async () => {
    const ok = await run(build({ range: jest.fn<any>().mockResolvedValue({ instructionalDays: 21, days: [] }) }));
    const down = await run(build({ range: jest.fn<any>().mockRejectedValue(new Error('identity unavailable')) }));
    expect(down.schoolDays).toBeNull();
    expect({ ...down, schoolDays: 21 }).toEqual(ok);
    expect(ok.items).toEqual([expect.objectContaining({ studentId: 'stu-1', attendanceRate: 50, recordedDays: 10, absentDays: 5 })]);
  });

  it('is null when no school calendar is provided', async () => {
    expect((await run(build())).schoolDays).toBeNull();
  });
});
