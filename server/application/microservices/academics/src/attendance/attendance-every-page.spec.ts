/**
 * #1665 — attendance reads that used to stop at the first page: the daily
 * summary (first 1,000 school-day rows and enrollments), the trend's
 * enrollment prefetch, and a section's roll for one date (first 100 marks).
 */
import { describe, expect, it, jest } from '@jest/globals';
import { AttendanceService } from './attendance.service';
import { SectionAttendanceService } from '../section-attendance/section-attendance.service';

const ctx = { tenantId: 'ten-1', userId: 'u-1', jwtToken: 'jwt', email: 'a@b.c', globalRole: 'TenantAdmin' } as any;
const key = (page: number) => Buffer.from(JSON.stringify({ page })).toString('base64');

/** Serves `rows` in pages of `size`, honouring the start key it handed out. */
function paged(rows: unknown[], size: number) {
  return (startKey?: { page: number }) => {
    const page = startKey?.page ?? 0;
    const items = rows.slice(page * size, (page + 1) * size);
    const more = (page + 1) * size < rows.length;
    return { items, lastEvaluatedKey: more ? key(page + 1) : undefined, hasMore: more };
  };
}

const school = { resolveScope: jest.fn<any>().mockResolvedValue({ type: 'school' }), filterByStudentScope: (_s: unknown, a: unknown[]) => a, isStudentInScope: () => true };

describe('getDailyAttendanceSummary reads every page (#1665)', () => {
  const marks = Array.from({ length: 1250 }, (_, i) => ({ studentId: `s${i}`, status: i >= 1100 ? 'absent' : 'present', date: '2026-06-10' }));
  const enrolled = Array.from({ length: 1250 }, (_, i) => ({ studentId: `s${i}`, status: 'enrolled', entityType: 'ENROLLMENT' }));

  function build() {
    const att = paged(marks, 400);
    const enr = paged(enrolled, 400);
    const queryGSI = jest.fn<any>(async (...args: any[]) => (args[3] === 'SCH_ATTEND#' ? att : enr)(args[10]));
    const svc = new (AttendanceService as any)({ getClient: jest.fn<any>().mockResolvedValue({}), queryGSI }, {}, {}, school);
    return { svc, queryGSI };
  }

  it('counts the absences after row 1,000 and every enrolled student', async () => {
    const { svc } = build();
    const out = await svc.getDailyAttendanceSummary('sch-1', '2026-06-10', ctx, 'ay-1');
    expect(out.present).toBe(1100);
    expect(out.absent).toBe(150);
    expect(out.totalStudents).toBe(1250);
  });

  it('the trend counts every enrolled student on each day', async () => {
    const { svc } = build();
    const [day] = await svc.getAttendanceTrend('sch-1', '2026-06-10', '2026-06-10', ctx, 'ay-1');
    expect(day.totalStudents).toBe(1250);
    expect(day.absent).toBe(150);
  });
});

describe('getSectionAttendanceByDate reads the whole roll (#1665)', () => {
  it('returns all 120 marks, including the exceptions after the 100th, with no further page', async () => {
    const rows = Array.from({ length: 120 }, (_, i) => ({
      tenantId: 'ten-1', schoolId: 'sch-1', sectionId: 'sec-1', studentId: `s${i}`, date: '2026-06-10',
      status: i >= 105 ? 'absent' : 'present', academicYearId: 'ay-1', entityKey: `SEC_ATTEND#sec-1#s${i}`,
    }));
    const serve = paged(rows, 100);
    const queryGSI = jest.fn<any>(async (...args: any[]) => serve(args[10]));
    const svc = new SectionAttendanceService(
      { getClient: jest.fn<any>().mockResolvedValue({}), queryGSI } as never, {} as never, {} as never, school as never, {} as never, {} as never,
    );

    const out = await svc.getSectionAttendanceByDate('sec-1', 'sch-1', '2026-06-10', ctx, 100);

    expect(out.items).toHaveLength(120);
    expect(out.items.filter((m) => m.status === 'absent')).toHaveLength(15);
    expect(out.hasMore).toBe(false);
    expect(out.lastEvaluatedKey).toBeUndefined();
    expect(queryGSI).toHaveBeenCalledTimes(2);
  });
});
