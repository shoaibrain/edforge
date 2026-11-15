import { BadRequestException } from '@nestjs/common';
import { decodeWalk, encodeWalk, isWalkCursor, matchStudents, numberSearch, searchableStudents } from './finance-search';

const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64');

describe('matchStudents', () => {
  const students = new Map([
    ['c', { fullName: 'Ram Bahadur Thapa', firstLastName: 'Ram Thapa', studentNumber: 'SN-1' }],
    ['a', { fullName: 'Sītā Rai' }],
    ['b', { fullName: 'Hari Bhattarai', studentNumber: 'SN-22' }],
    ['d', { fullName: 'Ram Bahadur Thapa' }],
  ]);

  it('matches any name part, first-plus-last, or the student number, in name order', () => {
    expect(matchStudents(students, 'rai')).toEqual(['b', 'a']);
    expect(matchStudents(students, 'ram thapa')).toEqual(['c']);
    expect(matchStudents(students, 'sita')).toEqual(['a']);
    expect(matchStudents(students, 'sn-22')).toEqual(['b']);
    expect(matchStudents(students, 'ram bahadur')).toEqual(['c', 'd']);
  });
});

describe('searchableStudents', () => {
  it('falls back to the billing-account names when the roster is unavailable', async () => {
    const db = { queryGSI: jest.fn()
      .mockResolvedValueOnce({ items: [{ studentId: 's1', studentName: 'Gita Thapa' }], lastEvaluatedKey: enc({ k: 1 }), hasMore: true })
      .mockResolvedValueOnce({ items: [{ studentId: 's2', studentName: 'Hari Rai' }], hasMore: false }) };
    const map = await searchableStudents(async () => new Map(), db as any, {} as any, 't', 's');
    expect([...map]).toEqual([['s1', { fullName: 'Gita Thapa' }], ['s2', { fullName: 'Hari Rai' }]]);
    expect(db.queryGSI.mock.calls[1][10]).toEqual({ k: 1 });
  });

  it('uses the roster when it has students', async () => {
    const db = { queryGSI: jest.fn() };
    const roster = new Map([['s1', { fullName: 'A B' }]]);
    expect(await searchableStudents(async () => roster, db as any, {} as any, 't', 's')).toBe(roster);
    expect(db.queryGSI).not.toHaveBeenCalled();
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
  it('round-trip and are told apart from key cursors', () => {
    const c = encodeWalk({ i: 3, o: 2, c: 'inner' });
    expect(decodeWalk(c)).toEqual({ i: 3, o: 2, c: 'inner' });
    expect(isWalkCursor(c)).toBe(true);
    expect(isWalkCursor(enc({ tenantId: 't', entityKey: 'e' }))).toBe(false);
    expect(decodeWalk(undefined)).toEqual({ i: 0 });
  });

  it.each([
    ['a key cursor', { tenantId: 't', entityKey: 'e' }],
    ['a negative index', { w: 1, i: -1 }],
    ['a fractional offset', { w: 1, i: 0, o: 1.5 }],
    ['an extra attribute', { w: 1, i: 0, x: 'y' }],
  ])('%s is a 400', (_n, cursor) => {
    expect(() => decodeWalk(enc(cursor))).toThrow(BadRequestException);
  });
});
