import { differences, screenReport, type PersonCopies } from './person-differences';

const rows = (over: { person?: Record<string, unknown>; user?: Record<string, unknown>; staff?: Record<string, unknown> } = {}) =>
  ({
    persons: [{ personId: 'p1', userId: 'u1', staffId: 's1', firstName: 'Sam', lastName: 'Lee', phone: '980', emails: [{ address: 'sam@x.test', type: 'work' }], ...over.person }],
    users: [{ userId: 'u1', staffId: 's1', personId: 'p1', firstName: 'Sam', lastName: 'Lee', phone: '980', ...over.user }],
    staff: [{ staffId: 's1', userId: 'u1', personId: 'p1', firstName: 'Sam', lastSurname: 'Lee', phone: '980', email: 'sam@x.test', ...over.staff }],
  }) as unknown as PersonCopies;

describe('person differences', () => {
  it('finds none when every copy matches', () => {
    expect(differences(rows({ person: { emails: [{ address: 'Sam@X.test', type: 'work' }] } }))).toEqual([]);
    expect(differences(rows({ person: { phone: '' }, user: { phone: undefined }, staff: { phone: undefined } }))).toEqual([]);
  });

  it('names the copy and field that drifted', () => {
    const found = differences(rows({ user: { phone: '981' }, staff: { lastSurname: 'Li' } }));
    expect(found.map((d) => [d.record, d.kind, d.field])).toEqual([['login', 'copy-differs', 'phone'], ['staff', 'copy-differs', 'lastName']]);
  });

  it('finds links that point one way', () => {
    expect(differences(rows({ user: { personId: 'p2' } })).map((d) => d.kind)).toEqual([
      'person-names-a-record-that-does-not-name-it', 'record-names-a-missing-person', 'linked-records-on-different-persons',
    ]);
    expect(differences(rows({ person: { staffId: undefined } })).map((d) => d.kind)).toContain('record-names-a-person-that-does-not-name-it');
    expect(differences(rows({ person: { userId: 'gone' } })).map((d) => d.kind)).toContain('person-names-a-missing-record');
  });

  it('finds a link changed by code that leaves persons alone', () => {
    const unlinked = rows({ user: { staffId: undefined }, staff: { userId: undefined } });
    expect(differences(unlinked).map((d) => d.kind)).toEqual(['person-holds-records-that-are-not-linked']);
    const joined = rows();
    delete joined.staff[0].personId;
    joined.persons[0].staffId = undefined;
    expect(differences(joined).map((d) => d.kind)).toEqual(['linked-records-on-different-persons']);
  });

  it('compares the work email and ignores key order', () => {
    expect(differences(rows({ person: { emails: [] } })).map((d) => d.field)).toEqual(['emails']);
    const phones = { person: { telephones: [{ number: '1', type: 'mobile' }] }, staff: { telephones: [{ type: 'mobile', number: '1' }] } };
    expect(differences(rows(phones))).toEqual([]);
  });

  it('shows counts only on screen', () => {
    const data = rows({ staff: { lastSurname: 'Li' } });
    const screen = screenReport('test', data, differences(data));
    expect(screen).toContain('staff copy-differs (lastName): 1');
    for (const secret of ['Sam', 'Lee', 'Li:', 'u1', 's1', 'p1', '980']) expect(screen).not.toContain(secret);
  });
});
