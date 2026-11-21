/**
 * ACAD-5.B01 (#1257.1, #1257.2) — `GET /academics/students?sort=&total=`.
 * The whole filtered, scoped roster is ordered before paging, the list
 * carries `total`, and the cursor is bound to the query.
 */
import { BadRequestException } from '@nestjs/common';
import { StudentsService } from './students.service';
import { compareStudents, listFingerprint } from './student-list-order';

const ctx = { tenantId: 'tenant-a', userId: 'u', jwtToken: 'jwt', role: 'TenantAdmin' } as any;
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64');

function student(id: string, first: string, last: string, grade: string, enrollmentDate?: string, extra: Record<string, unknown> = {}) {
  return { studentId: id, firstName: first, lastName: last, currentGradeLevel: grade, enrollmentDate, entityType: 'STUDENT', status: 'active', guardians: [], ...extra };
}

const ROSTER = [
  student('s1', 'Sita', 'Thapa', '10', '2025-04-14'),
  student('s2', 'Ram', 'Adhikari', 'LKG', '2024-04-15'),
  student('s3', 'Gita', 'Thapa', '2'),
  student('s4', 'Hari', 'Basnet', 'UKG', '2026-04-14'),
  student('s5', 'Anu', 'Karki', 'X-1', '2023-04-14'),
];

function build(pages: any[][], scope: any = { type: 'school' }) {
  const queryGSI = jest.fn(async (...args: any[]) => {
    const startKey = args[10] as { entityKey?: string } | undefined;
    const i = startKey?.entityKey ? Number(startKey.entityKey.slice(1)) + 1 : 0;
    const last = i >= pages.length - 1;
    return { items: pages[i] ?? [], hasMore: !last, lastEvaluatedKey: last ? undefined : b64({ tenantId: 't', entityKey: `k${i}`, gsi1pk: 'p', gsi1sk: `s${i}` }) };
  });
  const getItem = jest.fn(async (_c: unknown, _t: string, key: string) => ROSTER.find((s) => key.endsWith(s.studentId)));
  const ddb: any = { getClient: jest.fn().mockResolvedValue({}), queryGSI, getItem };
  const dataScope: any = { resolveScope: jest.fn().mockResolvedValue(scope) };
  const svc = new (StudentsService as any)(ddb, {}, {}, {}, dataScope, {}, {}, {}, {}) as StudentsService;
  return { svc, queryGSI };
}

async function pageAll(svc: StudentsService, filters: any, limit = 2, options: any = {}) {
  const ids: string[] = [];
  const totals: number[] = [];
  let cursor: string | undefined;
  do {
    const res = await svc.listStudents('school-1', ctx, limit, cursor, filters, options);
    ids.push(...res.items.map((s: any) => s.studentId));
    totals.push(res.total!);
    cursor = res.lastEvaluatedKey;
    if (res.hasMore) expect(cursor).toBeDefined();
  } while (cursor);
  return { ids, totals };
}

describe('compareStudents', () => {
  const order = (sort: any) => [...ROSTER].sort(compareStudents(sort)).map((s) => s.studentId);

  it('name: surname, then given name, then id', () => {
    expect(order('name')).toEqual(['s2', 's4', 's5', 's3', 's1']);
  });

  it('grade: grade order with unknown codes last, then name', () => {
    expect(order('grade')).toEqual(['s2', 's4', 's3', 's1', 's5']);
  });

  it('grade: the school\'s own codes in the school\'s order first (school-first, ACAD-REVIEW-55)', () => {
    const local = ['Class 10', 'Nursery', 'Class 1', 'KG-1', 'Class 2', 'KG-2', 'LKG'].map((g, i) => student(`l${i}`, 'A', 'B', g));
    const school = ['Nursery', 'KG-1', 'KG-2', 'Class 1', 'Class 2', 'Class 10'];
    expect([...local].sort(compareStudents('grade', school)).map((s) => s.currentGradeLevel)).toEqual([...school, 'LKG']);
  });

  it('enrollmentDate: oldest first, none last, then name', () => {
    expect(order('enrollmentDate')).toEqual(['s5', 's2', 's1', 's4', 's3']);
  });

  it('name ignores case and diacritics, and breaks ties by id', () => {
    const a = student('b', 'sita', 'THAPA', '1');
    const b = student('a', 'Sitá', 'thapa', '1');
    expect([a, b].sort(compareStudents('name')).map((s) => s.studentId)).toEqual(['a', 'b']);
  });
});

describe('listFingerprint', () => {
  it('differs by sort, filter, search and school, and ignores key order', () => {
    const base = listFingerprint('s', { sort: 'name', status: 'active' });
    expect(listFingerprint('s', { status: 'active', sort: 'name' })).toBe(base);
    expect(listFingerprint('s', { sort: 'grade', status: 'active' })).not.toBe(base);
    expect(listFingerprint('s', { sort: 'name', status: 'withdrawn' })).not.toBe(base);
    expect(listFingerprint('s', { sort: 'name', status: 'active', search: 'thapa' })).not.toBe(base);
    expect(listFingerprint('t', { sort: 'name', status: 'active' })).not.toBe(base);
  });
});

describe('StudentsService.listStudents sort and total', () => {
  it('sorts the whole roster across index pages before paging, with the same total on every page', async () => {
    const { svc } = build([ROSTER.slice(0, 3), [], ROSTER.slice(3)]);
    const { ids, totals } = await pageAll(svc, { sort: 'name' });
    expect(ids).toEqual(['s2', 's4', 's5', 's3', 's1']);
    expect(new Set(totals)).toEqual(new Set([5]));
  });

  it('applies grade, status and search filters before counting and sorting', async () => {
    const { svc, queryGSI } = build([ROSTER]);
    const res = await svc.listStudents('school-1', ctx, 10, undefined, { sort: 'grade', search: 'thapa', status: 'active', gradeLevel: '2' });
    expect(queryGSI.mock.calls[0][5]).toBe('entityType = :entityType AND currentGradeLevel = :gradeLevel AND #status = :status');
    // The stub returns every row; the search alone narrows it here.
    expect(res.items.map((s: any) => s.studentId)).toEqual(['s3', 's1']);
    expect(res.total).toBe(2);
  });

  it('total=true without a sort keeps index order and counts every match', async () => {
    const { svc } = build([ROSTER.slice(0, 2), ROSTER.slice(2)]);
    const res = await svc.listStudents('school-1', ctx, 2, undefined, {}, { withTotal: true });
    expect(res.items.map((s: any) => s.studentId)).toEqual(['s1', 's2']);
    expect(res).toMatchObject({ total: 5, hasMore: true });
  });

  it('a teacher sees and counts only students in scope', async () => {
    const { svc } = build([ROSTER], { type: 'section', role: 'Teacher', studentIds: ['s1', 's3'] });
    const res = await svc.listStudents('school-1', ctx, 10, undefined, { sort: 'name' });
    expect(res.items.map((s: any) => s.studentId)).toEqual(['s3', 's1']);
    expect(res.total).toBe(2);
  });

  it('a linked guardian gets their own children sorted, with a total', async () => {
    const { svc } = build([], { type: 'student', studentIds: ['s1', 's4'] });
    const res = await svc.listStudents('school-1', ctx, 10, undefined, { sort: 'name' });
    expect(res.items.map((s: any) => s.studentId)).toEqual(['s4', 's1']);
    expect(res.total).toBe(2);
  });

  it('a linked guardian\'s cursor resumes only its own query (ACAD-REVIEW-58)', async () => {
    const { svc } = build([], { type: 'student', studentIds: ['s1', 's2', 's4'] });
    const first = await svc.listStudents('school-1', ctx, 2, undefined, { sort: 'name' });
    const second = await svc.listStudents('school-1', ctx, 2, first.lastEvaluatedKey, { sort: 'name' });
    expect([...first.items, ...second.items].map((s: any) => s.studentId)).toEqual(['s2', 's4', 's1']);
    await expect(svc.listStudents('school-1', ctx, 2, first.lastEvaluatedKey, { sort: 'grade' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.listStudents('school-1', ctx, 2, first.lastEvaluatedKey, { sort: 'name', search: 'rai' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.listStudents('school-2', ctx, 2, first.lastEvaluatedKey, { sort: 'name' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses a cursor from another sort, another filter or the unsorted list', async () => {
    const { svc } = build([ROSTER]);
    const first = await svc.listStudents('school-1', ctx, 2, undefined, { sort: 'name' });
    await expect(svc.listStudents('school-1', ctx, 2, first.lastEvaluatedKey, { sort: 'grade' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.listStudents('school-1', ctx, 2, first.lastEvaluatedKey, { sort: 'name', status: 'active' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.listStudents('school-1', ctx, 2, first.lastEvaluatedKey, {})).rejects.toBeInstanceOf(BadRequestException);
    const gsiCursor = b64({ tenantId: 'tenant-a', entityKey: 'STUDENT#x', gsi1pk: 'p', gsi1sk: 's' });
    await expect(svc.listStudents('school-1', ctx, 2, gsiCursor, { sort: 'name' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('leaves the unsorted list without total unchanged (one bounded read, no total)', async () => {
    const { svc, queryGSI } = build([ROSTER.slice(0, 2)]);
    const res = await svc.listStudents('school-1', ctx, 2, undefined, {});
    expect(queryGSI).toHaveBeenCalledTimes(1);
    expect(queryGSI.mock.calls[0][8]).toBe(2);
    expect(res.total).toBeUndefined();
  });
});

describe('sort=grade reads the school\'s grade codes (ACAD-REVIEW-55)', () => {
  const local = [student('a', 'Asha', 'Rai', 'Class 1'), student('b', 'Bina', 'Rai', 'Nursery'), student('c', 'Chandra', 'Rai', 'KG-1')];
  const make = (getSchool: jest.Mock) => {
    const ddb: any = { getClient: jest.fn().mockResolvedValue({}), queryGSI: jest.fn().mockResolvedValue({ items: local, hasMore: false }) };
    const dataScope: any = { resolveScope: jest.fn().mockResolvedValue({ type: 'school' }) };
    return new (StudentsService as any)(ddb, {}, { getSchool }, {}, dataScope, {}, {}, {}, {}) as StudentsService;
  };

  it('orders by the school\'s enabledGradeLevels', async () => {
    const getSchool = jest.fn().mockResolvedValue({ enabledGradeLevels: ['Nursery', 'KG-1', 'Class 1'] });
    const res = await make(getSchool).listStudents('school-1', ctx, 10, undefined, { sort: 'grade' });
    expect(res.items.map((s: any) => s.studentId)).toEqual(['b', 'c', 'a']);
    expect(getSchool).toHaveBeenCalledWith('school-1', expect.objectContaining({ tenantId: 'tenant-a' }));
  });

  it('falls back to the platform order when the school cannot be read, and reads it only for sort=grade', async () => {
    const failing = jest.fn().mockRejectedValue(new Error('identity down'));
    const res = await make(failing).listStudents('school-1', ctx, 10, undefined, { sort: 'grade' });
    expect(res.items.map((s: any) => s.studentId)).toEqual(['a', 'c', 'b']);
    const unused = jest.fn();
    await make(unused).listStudents('school-1', ctx, 10, undefined, { sort: 'name' });
    expect(unused).not.toHaveBeenCalled();
  });
});
