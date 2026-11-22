/**
 * ACAD-5.B03 (#1257.4) — `GET /academics/attendance/student-trends`: no cap
 * on the ids, `all=true` for the caller's whole scope, every page of each
 * date, and a failed date reported as partial rather than a lower rate.
 */
import { AttendanceService } from './attendance.service';

const ctx = { tenantId: 't', userId: 'u', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64');
const rec = (studentId: string, date: string, status: string) => ({ studentId, date, status, entityType: 'SCH_ATTENDANCE' });

function build(byDate: Record<string, any[][]>, scope: any = { type: 'school' }, failDates: string[] = []) {
  const queryGSI = jest.fn(async (...args: any[]) => {
    const date = String(args[2]).split('#').pop()!;
    if (failDates.includes(date)) throw new Error('throttled');
    const pages = byDate[date] ?? [[]];
    const i = args[10]?.page ?? 0;
    const more = i < pages.length - 1;
    return { items: pages[i], hasMore: more, lastEvaluatedKey: more ? b64({ page: i + 1 }) : undefined };
  });
  const dataScope: any = {
    resolveScope: jest.fn().mockResolvedValue(scope),
    filterByStudentScope: (s: any, items: any[]) => (s.type === 'school' ? items : items.filter((i) => s.studentIds.includes(i.studentId))),
  };
  const ddb: any = { getClient: jest.fn().mockResolvedValue({}), queryGSI };
  return { svc: new (AttendanceService as any)(ddb, {}, {}, dataScope) as AttendanceService, queryGSI };
}

describe('AttendanceService.getStudentTrends (5.B03)', () => {
  it('answers more than 50 ids in one call', async () => {
    const ids = Array.from({ length: 261 }, (_, i) => `s${i}`);
    const { svc } = build({ '2026-11-02': [ids.map((id) => rec(id, '2026-11-02', 'present'))] });
    const res = await svc.getStudentTrends('school', ids, '2026-11-02', '2026-11-02', ctx);
    expect(Object.keys(res.trends)).toHaveLength(261);
    expect(res.partial).toBeUndefined();
  });

  it('reads every page of a date', async () => {
    const { svc, queryGSI } = build({ '2026-11-02': [[rec('a', '2026-11-02', 'present')], [], [rec('b', '2026-11-02', 'absent')]] });
    const res = await svc.getStudentTrends('school', ['a', 'b'], '2026-11-02', '2026-11-02', ctx);
    expect(queryGSI).toHaveBeenCalledTimes(3);
    expect(res.trends.a.rate).toBe(100);
    expect(res.trends.b).toMatchObject({ rate: 0, absentDays: 1 });
  });

  it('all=true returns every student in scope and no one outside it', async () => {
    const day = [rec('a', '2026-11-02', 'present'), rec('b', '2026-11-02', 'present'), rec('c', '2026-11-02', 'absent')];
    const { svc } = build({ '2026-11-02': [day] }, { type: 'section', studentIds: ['a', 'c'] });
    const res = await svc.getStudentTrends('school', [], '2026-11-02', '2026-11-02', ctx, { all: true });
    expect(Object.keys(res.trends).sort()).toEqual(['a', 'c']);
  });

  it('a requested id outside the caller scope is not returned', async () => {
    const { svc } = build({ '2026-11-02': [[rec('a', '2026-11-02', 'present'), rec('b', '2026-11-02', 'present')]] }, { type: 'section', studentIds: ['a'] });
    const res = await svc.getStudentTrends('school', ['a', 'b'], '2026-11-02', '2026-11-02', ctx);
    expect(Object.keys(res.trends)).toEqual(['a']);
  });

  it('a date that failed to read makes the result partial and names it', async () => {
    const { svc } = build({ '2026-11-02': [[rec('a', '2026-11-02', 'present')]] }, { type: 'school' }, ['2026-11-03']);
    const res = await svc.getStudentTrends('school', ['a'], '2026-11-02', '2026-11-03', ctx);
    expect(res).toMatchObject({ partial: true, unavailableDates: ['2026-11-03'] });
    expect(res.trends.a.totalDays).toBe(1);
  });

  it('no ids and no all, or no window, reads nothing', async () => {
    const { svc, queryGSI } = build({});
    expect(await svc.getStudentTrends('school', [], '2026-11-02', '2026-11-02', ctx)).toEqual({ trends: {} });
    expect(await svc.getStudentTrends('school', ['a'], '', '2026-11-02', ctx, { all: true })).toEqual({ trends: {} });
    expect(queryGSI).not.toHaveBeenCalled();
  });
});
