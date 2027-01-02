import { holdings, importPairs, screenReport } from './person-duplicate-holdings';
import { previewPeople, type IdentityRows } from './person-record-preview';

describe('what a likely import duplicate holds', () => {
  const tables = [
    { table: 'academics', rows: [
      { entityKey: 'SECTION#1', entityType: 'SECTION', primaryTeacherId: 'st-dup' },
      { entityKey: 'SECTION#2', entityType: 'SECTION', coTeacherIds: ['x', 'st-dup'] },
      { entityKey: 'COVER#1', entityType: 'COVER', offeredTo: [{ staffId: 'st-dup' }] },
      { entityKey: 'SECTION#3', entityType: 'SECTION', primaryTeacherId: 'st-real' },
    ] },
    { table: 'identity', rows: [
      { entityKey: 'STAFF#st-dup', entityType: 'STAFF', staffId: 'st-dup', gsi1pk: 'X#st-dup' },
      { entityKey: 'STAFF#st-dup#LEAVE#1', entityType: 'LEAVE', staffId: 'st-dup' },
    ] },
  ];

  it('finds the id in any field, one line per row', () => {
    expect(holdings(tables, 'st-dup').map((h) => [h.table, h.entityType, h.field, h.keys.length])).toEqual([
      ['academics', 'COVER', 'offeredTo[].staffId', 1],
      ['academics', 'SECTION', 'coTeacherIds[]', 1],
      ['academics', 'SECTION', 'primaryTeacherId', 1],
      ['identity', 'LEAVE', 'staffId', 1],
      ['identity', 'STAFF', 'staffId', 1],
    ]);
  });

  it('takes the two records of each marked pair and shows no name or id', () => {
    const rows = {
      users: [{ userId: 'u1', staffId: 'st-real', firstName: 'Sam', lastName: 'Lee', email: 'sam@x.test' }],
      staff: [
        { staffId: 'st-real', userId: 'u1', firstName: 'Sam', lastSurname: 'Lee', email: 'sam@x.test' },
        { staffId: 'st-dup', firstName: 'SAM', lastSurname: 'Lee', email: 'a1@pending.edforge.invalid' },
      ],
    } as unknown as IdentityRows;
    const pairs = importPairs(previewPeople(rows));
    expect(pairs.map((p) => [p.pair, p.side, p.staffId])).toEqual([[1, 'real record', 'st-real'], [1, 'placeholder record', 'st-dup']]);
    const screen = screenReport('test', pairs.map((p) => ({ ...p, holds: holdings(tables, p.staffId) })));
    expect(screen).toContain('pair 1, placeholder record:');
    for (const secret of ['st-dup', 'st-real', 'Sam', 'SECTION#']) expect(screen).not.toContain(secret);
  });
});
