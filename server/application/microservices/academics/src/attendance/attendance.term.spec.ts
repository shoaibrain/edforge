/** A term's attendance per student, as kept on a published result card. */
import { describe, expect, it, jest } from '@jest/globals';
import { AttendanceService } from './attendance.service';

const ctx = { tenantId: 't1', userId: 'u1', jwtToken: 'jwt', role: 'TenantAdmin' } as any;

function setup(rows: Array<{ date: string; status: string }>, periods = [{ termId: 'term-1', startDate: '2026-01-05', endDate: '2026-03-27' }]) {
  const ddb: any = {
    getClient: jest.fn<any>().mockResolvedValue({}),
    getTableName: () => 'academics',
    queryGSI: jest.fn<any>(async (_c: unknown, index: string, pk: string, prefix: string) => ({
      items: index === 'GSI2' && prefix === 'SCH_ATTEND#' && pk.includes('s-1') ? rows.map((r) => ({ schoolId: 'school-1', ...r, studentId: 's-1' })) : [],
    })),
    query: jest.fn<any>().mockResolvedValue({ items: [] }),
  };
  const identity: any = {
    getGradingPeriods: jest.fn<any>().mockResolvedValue(periods),
    getTenantTimezone: jest.fn<any>().mockResolvedValue('UTC'),
  };
  const calendar: any = {
    range: jest.fn<any>(async (_s: string, q: { from: string; to: string }) => ({
      days: ['2026-01-06', '2026-01-07', '2026-03-20'].filter((d) => d >= q.from && d <= q.to).map((date) => ({ date, isInstructionalDay: true })),
    })),
  };
  const service = new AttendanceService(ddb, {} as any, identity, {} as any, undefined, calendar);
  return { service, ddb, identity };
}

describe('AttendanceService.termAttendance', () => {
  it('counts the term days only, without identity, and leaves out a student with no marked day', async () => {
    const { service, ddb, identity } = setup([
      { date: '2025-12-30', status: 'absent' },
      { date: '2026-01-06', status: 'present' },
      { date: '2026-01-07', status: 'present' },
      { date: '2026-01-08', status: 'absent' },
      { date: '2026-01-09', status: 'excused' },
      { date: '2026-04-02', status: 'absent' },
    ]);
    const basis = (await service.termBasis('school-1', 'year-1', 'term-1', ctx))!;
    identity.getGradingPeriods.mockClear();
    const out = await service.termAttendance(basis, 'school-1', 'year-1', ['s-1', 's-2'], { tenantId: 't1', jwtToken: '' } as any, ddb);
    expect(out.get('s-1')).toMatchObject({ startDate: '2026-01-05', endDate: '2026-03-27', totalDays: 4, present: 2, absent: 1, excused: 1, late: 0, halfDay: 0 });
    expect(out.has('s-2')).toBe(false);
    expect(identity.getGradingPeriods).not.toHaveBeenCalled();
  });

  it('counts only the marks of the card’s school for a student who moved', async () => {
    const { service, ddb } = setup([
      { date: '2026-01-06', status: 'present' },
      { date: '2026-01-07', status: 'absent', schoolId: 'school-2' } as never,
    ]);
    const classroom = (date: string, schoolId: string) => ({ studentId: 's-1', sectionId: `section-${schoolId}`, schoolId, date, status: 'absent' });
    ddb.queryGSI.mockImplementation(async (_c: unknown, index: string, pk: string, prefix: string) => ({
      items: !pk.includes('s-1') ? []
        : prefix === 'SCH_ATTEND#'
          ? [{ date: '2026-01-06', status: 'present', schoolId: 'school-1' }, { date: '2026-01-07', status: 'absent', schoolId: 'school-2' }]
          : [classroom('2026-03-20', 'school-2')],
    }));
    const basis = (await service.termBasis('school-1', 'year-1', 'term-1', ctx))!;
    const out = await service.termAttendance(basis, 'school-1', 'year-1', ['s-1'], { tenantId: 't1', jwtToken: '' } as any, ddb);
    expect(out.get('s-1')).toMatchObject({ totalDays: 1, present: 1, absent: 0 });
  });

  it('runs to the day asked for, school days included, when the term ends later', async () => {
    const { service } = setup([]);
    await expect(service.termBasis('school-1', 'year-1', 'term-1', ctx, new Date('2026-01-07T12:00:00Z')))
      .resolves.toMatchObject({ endDate: '2026-01-07', schoolDays: ['2026-01-06', '2026-01-07'] });
  });

  it('gives nothing for a term it cannot find', async () => {
    const { service } = setup([], []);
    await expect(service.termBasis('school-1', 'year-1', 'term-1', ctx)).resolves.toBeNull();
  });
});
