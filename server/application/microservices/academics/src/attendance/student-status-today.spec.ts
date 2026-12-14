/** #1611 — who is absent today and who is back, from the school-day records. */
import { describe, expect, it, jest } from '@jest/globals';
import { AttendanceService } from './attendance.service';

const rec = (studentId: string, date: string, status: string) => ({ studentId, date, status });

function service(records: any[]) {
  const svc: any = Object.create(AttendanceService.prototype);
  svc.dynamoDBClient = { getClient: jest.fn<any>().mockResolvedValue({}) };
  svc.identityClient = { getTenantTimezone: jest.fn<any>().mockResolvedValue('Asia/Kathmandu') };
  svc.logger = { warn: jest.fn() };
  svc.schoolDayRecords = jest.fn<any>(async (_c: any, _s: string, dates: string[]) => {
    expect(dates).toHaveLength(8);
    const byStudent = new Map<string, any[]>();
    for (const r of records) byStudent.set(r.studentId, [...(byStudent.get(r.studentId) ?? []), r]);
    return { byStudent, partial: false };
  });
  return svc as AttendanceService;
}
const NOW = new Date('2026-12-14T06:00:00Z');

describe('AttendanceService.studentStatusToday', () => {
  it('splits today’s absent from those back after an earlier absence', async () => {
    const out = await service([
      rec('a', '2026-12-14', 'absent'),
      rec('b', '2026-12-14', 'present'), rec('b', '2026-12-11', 'absent'),
      rec('c', '2026-12-14', 'late'), rec('c', '2026-12-11', 'present'),
      rec('d', '2026-12-14', 'excused'),
      rec('e', '2026-12-11', 'absent'),
    ]).studentStatusToday('school', {} as any, NOW);
    expect(out).toMatchObject({ date: '2026-12-14', recorded: true, partial: false });
    expect([...out.absent].sort()).toEqual(['a', 'd']);
    expect([...out.back]).toEqual(['b']);
  });

  it('reports recorded=false and empty sets before today’s register is taken', async () => {
    const out = await service([rec('a', '2026-12-11', 'absent')]).studentStatusToday('school', {} as any, NOW);
    expect(out).toMatchObject({ recorded: false });
    expect(out.absent.size + out.back.size).toBe(0);
  });
});
