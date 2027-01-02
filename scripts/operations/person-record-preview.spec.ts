import { previewPeople, screenReport, type IdentityRows } from './person-record-preview';

const user = (userId: string, over: Record<string, unknown> = {}) => ({ userId, email: `${userId}@x.test`, firstName: 'Ana', lastName: userId, ...over });
const staff = (staffId: string, over: Record<string, unknown> = {}) => ({ staffId, email: `${staffId}@x.test`, firstName: 'Sam', lastSurname: staffId, ...over });
const rows = (over: Record<string, unknown>) => ({ users: [], staff: [], ...over }) as unknown as IdentityRows;

describe('person record preview', () => {
  it('makes one person from a login and a staff record that name each other', () => {
    const result = previewPeople(rows({
      users: [user('u1', { firstName: 'Sam', lastName: 'Lee', staffId: 's1', phone: '+977 980-000-0001' })],
      staff: [staff('s1', { userId: 'u1', lastSurname: 'Lee', phone: '9800000001', birthDate: '1990-02-03' })],
    }));
    expect(result.people).toEqual([expect.objectContaining({ userId: 'u1', staffId: 's1', firstName: 'Sam', lastName: 'Lee', phone: '9800000001', birthDate: '1990-02-03', emails: ['u1@x.test', 's1@x.test'], toSettle: {} })]);
    expect(result.oneSided).toEqual([]);
    expect(result.possiblySame).toEqual([]);
  });

  it('leaves a disputed field unfilled and lists both values', () => {
    const [person] = previewPeople(rows({
      users: [user('u1', { firstName: 'Samuel', lastName: 'Lee', staffId: 's1' })],
      staff: [staff('s1', { userId: 'u1', lastSurname: 'Lee' })],
    })).people;
    expect(person.firstName).toBeUndefined();
    expect(person.toSettle).toEqual({ firstName: { login: 'Samuel', staff: 'Sam' } });
  });

  it('reads the typed telephone numbers of a staff record', () => {
    const result = previewPeople(rows({
      users: [user('u1', { phone: '9800000001', staffId: 's1' }), user('u2', { firstName: 'Bo', phone: '9811111111' })],
      staff: [staff('s1', { userId: 'u1', telephones: [{ telephoneNumber: '9811111111', telephoneNumberTypeDescriptor: 'mobile' }] })],
    }));
    const person = result.people[0];
    expect(person.toSettle.phone).toEqual({ login: '9800000001', staff: '9811111111' });
    expect(person.phones).toContainEqual({ number: '9811111111', from: 'staff', type: 'mobile' });
    expect(result.possiblySame).toEqual([{ a: 'P1', b: 'P2', reasons: ['phone'] }]);
  });

  it('does not treat two different short numbers as equal', () => {
    const [person] = previewPeople(rows({
      users: [user('u1', { phone: '12345', staffId: 's1' })],
      staff: [staff('s1', { userId: 'u1', phone: '54321' })],
    })).people;
    expect(person.phone).toBeUndefined();
    expect(person.toSettle.phone).toEqual({ login: '12345', staff: '54321' });
  });

  it('does not join on a one-sided pointer', () => {
    const result = previewPeople(rows({
      users: [user('u1'), user('u2', { staffId: 'gone' })],
      staff: [staff('s1', { userId: 'u1' }), staff('s2', { userId: 'nobody' })],
    }));
    expect(result.people.map((p) => [p.userId, p.staffId])).toEqual([['u1', undefined], ['u2', undefined], [undefined, 's1'], [undefined, 's2']]);
    expect(result.oneSided.map((o) => o.kind)).toEqual([
      'staff-names-a-login-that-does-not-name-it', 'staff-names-a-missing-login', 'login-names-a-missing-staff-record',
    ]);
  });

  it('points out a second record of the same human on another email', () => {
    const result = previewPeople(rows({
      users: [user('u1', { firstName: 'SAM', lastName: 'LEE' })],
      staff: [staff('s1', { lastSurname: 'Lee' })],
    }));
    expect(result.people).toHaveLength(2);
    expect(result.possiblySame).toEqual([{ a: 'P1', b: 'P2', reasons: ['name'] }]);
  });

  it('gives a disabled login and an archived staff record a person too', () => {
    const result = previewPeople(rows({ users: [user('u1', { status: 'inactive' })], staff: [staff('s1', { archivedAt: '2026-12-01' })] }));
    expect(result.people).toHaveLength(2);
  });

  it('shows counts only on screen', () => {
    const screen = screenReport('test', previewPeople(rows({
      users: [user('u1', { firstName: 'Samuel', lastName: 'Lee', staffId: 's1', phone: '9800000001' })],
      staff: [staff('s1', { userId: 'u1', lastSurname: 'Lee', birthDate: '1990-02-03' }), staff('s2', { lastSurname: 'Lee' })],
    })));
    expect(screen).toContain('people that would be made: 2');
    expect(screen).toContain('firstName: 1');
    for (const secret of ['Samuel', 'Lee', 'x.test', '9800000001', '1990', 'u1', 's1']) expect(screen).not.toContain(secret);
  });
});
