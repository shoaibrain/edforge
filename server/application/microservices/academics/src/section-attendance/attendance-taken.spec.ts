import { refreshAttendanceTaken } from './attendance-taken';

const DATE = '2026-12-10';
const ids = { tenantId: 't1', userId: 'u1', schoolId: 'sch', sectionId: 'sec', date: DATE };
const enrol = (studentId: string, over: Record<string, unknown> = {}) => ({ studentId, isActive: true, enrolledAt: '2026-04-15', ...over });

function db(marks: string[], roster: any[], pageSize = 2) {
  const page = <T>(rows: T[], start?: { entityKey: string }) => {
    const from = start ? Number(start.entityKey) : 0;
    const more = from + pageSize < rows.length;
    const next = more ? Buffer.from(JSON.stringify({ tenantId: 't1', entityKey: String(from + pageSize) })).toString('base64') : undefined;
    return { items: rows.slice(from, from + pageSize), lastEvaluatedKey: next, hasMore: more };
  };
  return {
    query: jest.fn(async (_c, _t, _sk, _f, _v, _n, _l, startKey) => page(marks.map((studentId) => ({ studentId })), startKey)),
    queryGSI: jest.fn(async (_c, _i, _pk, _sk, _o, _f, _v, _n, _l, _a, startKey) => page(roster, startKey)),
    updateItem: jest.fn(),
    deleteItem: jest.fn(),
  };
}

describe('the taken marker follows the saved marks (#1666)', () => {
  it('a one-row correction keeps the true roster and record counts, not 1/1; every page is drained', async () => {
    const roster = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'].map((s) => enrol(s));
    const d = db(roster.map((r) => r.studentId), roster);
    expect(await refreshAttendanceTaken(d as any, {} as any, ids, 'now')).toEqual({ totalStudents: 9, studentsRecorded: 9 });
    expect(d.query.mock.calls.length).toBeGreaterThan(1);
    expect(d.queryGSI.mock.calls.length).toBeGreaterThan(1);
    const values = d.updateItem.mock.calls[0][4];
    expect(values).toMatchObject({ ':total': 9, ':recorded': 9 });
    expect(d.updateItem.mock.calls[0][3]).toContain('takenBy = if_not_exists(takenBy, :by)');
  });

  it('counts a student withdrawn after the date, not one who joined later', async () => {
    const roster = [enrol('a'), enrol('w', { isActive: false, endDate: '2026-12-12' }), enrol('late', { enrolledAt: '2026-12-11' })];
    const d = db(['a', 'w'], roster);
    expect(await refreshAttendanceTaken(d as any, {} as any, ids, 'now')).toEqual({ totalStudents: 2, studentsRecorded: 2 });
  });

  it('clearing the last mark deletes the marker', async () => {
    const d = db([], [enrol('a')]);
    expect(await refreshAttendanceTaken(d as any, {} as any, ids, 'now')).toBeNull();
    expect(d.deleteItem).toHaveBeenCalledWith({}, 't1', `SEC_ATTEND_TAKEN#${DATE}#sec`);
    expect(d.updateItem).not.toHaveBeenCalled();
  });
});
