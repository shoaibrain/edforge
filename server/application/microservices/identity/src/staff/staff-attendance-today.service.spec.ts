/** #1611 — awayToday / notSignedInToday on the staff summary. */
import { describe, expect, it, jest } from '@jest/globals';
import { StaffAttendanceTodayService } from './staff-attendance-today.service';

const ctx = { tenantId: 't1', jwtToken: 'jwt' } as any;
const NOW = new Date('2026-12-14T06:00:00Z');

function service(config: any, day: any) {
  return new StaffAttendanceTodayService({
    getClient: jest.fn<any>().mockResolvedValue({}),
    getItem: jest.fn<any>(async (_c: any, _t: string, key: string) => {
      if (key.includes('STAFF_ATTENDANCE')) return day;
      if (key.startsWith('SCHOOL#') || key.includes('CONFIG')) return config;
      return { regional: { defaultTimezone: 'Asia/Kathmandu' } };
    }),
  } as any);
}

describe('StaffAttendanceTodayService', () => {
  it('counts away and not-signed-in from today’s marked day', async () => {
    const day = { entries: [
      { staffId: 'a', status: 'present' }, { staffId: 'b', status: 'late' },
      { staffId: 'c', status: 'absent' }, { staffId: 'd', status: 'on_leave' }, { staffId: 'e', status: 'half_day' },
    ] };
    const out = await service({ features: { staffAttendance: true } }, day).forSchool('s', 8, ctx, NOW);
    expect(out).toEqual({ awayToday: 2, notSignedInToday: 5 });
  });

  it('is left out when staff attendance is off or today is not marked', async () => {
    expect(await service({ features: {} }, { entries: [] }).forSchool('s', 8, ctx, NOW)).toBeUndefined();
    expect(await service({ features: { staffAttendance: true } }, null).forSchool('s', 8, ctx, NOW)).toBeUndefined();
  });
});
