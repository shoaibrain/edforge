import { BadRequestException } from '@nestjs/common';
import {
  clearAccountNamesCache, decodeWalk, encodeWalk, matchStudents, numberSearch, resumeAt, searchableStudents, walkSubjects,
  type MatchedStudent,
} from './finance-search';

const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64');

describe('matchStudents', () => {
  const students = new Map([
    ['c', { fullName: 'Ram Bahadur Thapa', firstLastName: 'Ram Thapa', studentNumber: 'SN-1' }],
    ['a', { fullName: 'Sītā Rai' }],
    ['b', { fullName: 'Hari Bhattarai', studentNumber: 'SN-22' }],
    ['d', { fullName: 'Ram Bahadur Thapa' }],
  ]);
  const ids = (term: string) => matchStudents(students, term).map((s) => s.id);

  it('matches any name part, first-plus-last, or the student number, in (name, id) order', () => {
    expect(ids('rai')).toEqual(['b', 'a']);
    expect(ids('ram thapa')).toEqual(['c']);
    expect(ids('sita')).toEqual(['a']);
    expect(ids('sn-22')).toEqual(['b']);
    expect(ids('ram bahadur')).toEqual(['c', 'd']);
  });
});

describe('searchableStudents', () => {
  beforeEach(() => clearAccountNamesCache());
  const accounts = () => ({ queryGSI: jest.fn()
    .mockResolvedValueOnce({ items: [{ studentId: 's1', studentName: 'Gita Thapa' }], lastEvaluatedKey: enc({ k: 1 }), hasMore: true })
    .mockResolvedValueOnce({ items: [{ studentId: 'gone', studentName: 'Hari Rai' }], hasMore: false }) });

  it('is the roster plus the billing-account names of students the roster no longer lists', async () => {
    const db = accounts();
    const roster = new Map([['s1', { fullName: 'Gita Kumari Thapa' }]]);
    const map = await searchableStudents(async () => roster, db as any, {} as any, 't', 's');
    expect([...map]).toEqual([['s1', { fullName: 'Gita Kumari Thapa' }], ['gone', { fullName: 'Hari Rai' }]]);
    expect(db.queryGSI.mock.calls[1][10]).toEqual({ k: 1 });
  });

  it('falls back to the billing-account names alone when the roster is unavailable, and reuses them briefly', async () => {
    const db = accounts();
    expect((await searchableStudents(async () => new Map(), db as any, {} as any, 't', 's')).size).toBe(2);
    await searchableStudents(async () => new Map(), db as any, {} as any, 't', 's');
    expect(db.queryGSI).toHaveBeenCalledTimes(2);
  });
});

describe('numberSearch', () => {
  it('routes RCP and INV prefixes, case-insensitively; anything else is a name', () => {
    expect(numberSearch(' rcp-sch-2611 ')).toEqual({ kind: 'receipt', prefix: 'RCP-SCH-2611' });
    expect(numberSearch('inv-2083-01')).toEqual({ kind: 'invoice', prefix: 'INV-2083-01' });
    expect(numberSearch('ram')).toBeUndefined();
    expect(numberSearch(undefined)).toBeUndefined();
  });
});

describe('walk cursors', () => {
  it('round-trip', () => {
    expect(decodeWalk(encodeWalk({ k: 'ram thapa', id: 'x', o: 2 }))).toEqual({ k: 'ram thapa', id: 'x', o: 2, x: false });
    expect(decodeWalk(encodeWalk({ k: 'ram thapa', id: 'x', x: true }))).toEqual({ k: 'ram thapa', id: 'x', o: undefined, x: true });
    expect(decodeWalk(undefined)).toBeUndefined();
  });

  it.each([
    ['a key cursor', { tenantId: 't', entityKey: 'e' }],
    ['a position index', { w: 1, i: 3 }],
    ['no id', { w: 1, k: 'a' }],
    ['a fractional offset', { w: 1, k: 'a', id: 'b', o: 1.5 }],
    ['offset and exclusive together', { w: 1, k: 'a', id: 'b', o: 1, x: 1 }],
    ['an extra attribute', { w: 1, k: 'a', id: 'b', y: 'z' }],
  ])('%s is a 400', (_n, cursor) => {
    expect(() => decodeWalk(enc(cursor))).toThrow(BadRequestException);
  });

  it('resumes by name and id, so a student added before the cursor is neither skipped nor repeated', () => {
    const before: MatchedStudent[] = [{ key: 'a', id: '1' }, { key: 'b', id: '2' }, { key: 'c', id: '3' }];
    const after: MatchedStudent[] = [{ key: 'a', id: '1' }, { key: 'aa', id: '9' }, { key: 'b', id: '2' }, { key: 'c', id: '3' }];
    expect(resumeAt(after, { k: 'b', id: '2', o: 1 })).toEqual({ index: 2, offset: 1 });
    expect(resumeAt(after, { k: 'b', id: '2', x: true })).toEqual({ index: 3, offset: 0 });
    // The cursor's student left the roster: resume at the next one, from its first row.
    expect(resumeAt(before.filter((s) => s.id !== '2'), { k: 'b', id: '2', o: 1 })).toEqual({ index: 1, offset: 0 });
  });
});

describe('walkSubjects', () => {
  const subject = (key: string, n: number) => ({ key, id: key, rows: async () => Array.from({ length: n }, (_, i) => `${key}${i}`) });

  it('pages through every row once, across subjects, with offsets and exclusive cursors', async () => {
    const all = [subject('a', 3), subject('b', 0), subject('c', 5), subject('d', 1)];
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const { index, offset } = resumeAt(all, decodeWalk(cursor));
      const slice = all.slice(index, index + 2);
      const page = await walkSubjects(slice, offset, 2, index + slice.length < all.length);
      seen.push(...page.items);
      if (page.hasMore) expect(page.lastEvaluatedKey).toBeDefined();
      if (!page.hasMore) break;
      cursor = page.lastEvaluatedKey;
    }
    expect(seen).toEqual(['a0', 'a1', 'a2', 'c0', 'c1', 'c2', 'c3', 'c4', 'd0']);
  });

  it('is partial when the subject budget runs out before the page fills', async () => {
    const page = await walkSubjects([subject('a', 1), subject('b', 0)], 0, 10, true);
    expect(page).toMatchObject({ items: ['a0'], hasMore: true, partial: true });
    expect(decodeWalk(page.lastEvaluatedKey)).toMatchObject({ k: 'b', id: 'b', x: true });
  });
});
