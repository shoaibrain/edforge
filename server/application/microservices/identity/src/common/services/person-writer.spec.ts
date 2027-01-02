import type { Person } from '../entities/person.entity';
import { personWrite } from './person-writer';

const person = (over: Partial<Person> = {}) => ({
  tenantId: 't1', entityKey: 'PERSON#p1', entityType: 'PERSON', personId: 'p1', sourceSystem: 'edforge',
  firstName: 'Sam', lastName: 'Lee', version: 3, userId: 'u1', staffId: 's1', ...over,
}) as Person;

const write = (change: Parameters<typeof personWrite>[0]['change'], over: Partial<Person> = {}) =>
  personWrite({ table: 'identity', person: person(over), change, now: '2027-01-02T00:00:00Z', by: 'admin' });

/** Attribute -> value of one update, for reading the items back. */
const set = (item: ReturnType<typeof write>[number]) => {
  const { UpdateExpression, ExpressionAttributeNames: names, ExpressionAttributeValues: values } = item.Update;
  return Object.fromEntries([...UpdateExpression.matchAll(/(#f\d+) = (:v\d+)/g)].map(([, n, v]) =>
    [(names as Record<string, string>)[n], (values as Record<string, unknown>)[v]]));
};

describe('personWrite', () => {
  it('writes the person and both copies under their own field names', () => {
    const items = write({ lastName: 'Li', phone: '980' });
    expect(items.map((i) => i.Update.Key.entityKey)).toEqual(['PERSON#p1', 'USER#u1', 'STAFF#s1']);
    expect(set(items[0])).toMatchObject({ lastName: 'Li', phone: '980', updatedBy: 'admin' });
    expect(set(items[1])).toMatchObject({ lastName: 'Li', phone: '980' });
    expect(set(items[2])).toMatchObject({ lastSurname: 'Li', phone: '980' });
    expect(set(items[2])).not.toHaveProperty('lastName');
  });

  it('refuses a stale person and a record that no longer belongs to it', () => {
    const [own, login] = write({ firstName: 'Samuel' });
    expect(own.Update.ExpressionAttributeNames['#expect']).toBe('version');
    expect(own.Update.ExpressionAttributeValues[':expect']).toBe(3);
    expect(login.Update.ExpressionAttributeNames['#expect']).toBe('personId');
    expect(login.Update.ExpressionAttributeValues[':expect']).toBe('p1');
  });

  it('leaves the login alone for a field it does not hold', () => {
    expect(write({ birthDate: '1990-02-03' }).map((i) => i.Update.Key.entityKey)).toEqual(['PERSON#p1', 'STAFF#s1']);
  });

  it('writes only the records the person has', () => {
    expect(write({ phone: '980' }, { userId: undefined }).map((i) => i.Update.Key.entityKey)).toEqual(['PERSON#p1', 'STAFF#s1']);
  });

  it('writes the copies of any field passed, and nothing when none is', () => {
    expect(write({ firstName: 'Sam' }).map((i) => i.Update.Key.entityKey)).toEqual(['PERSON#p1', 'USER#u1', 'STAFF#s1']);
    expect(write({ phone: undefined })).toEqual([]);
  });

  it('removes a cleared field from the person and every copy', () => {
    const items = write({ photoKey: null, photoVersion: null });
    for (const item of items) {
      const names = item.Update.ExpressionAttributeNames as Record<string, string>;
      expect(item.Update.UpdateExpression).toContain(' REMOVE #r0, #r1');
      expect([names['#r0'], names['#r1']]).toEqual(['photoKey', 'photoVersion']);
      expect(Object.values(item.Update.ExpressionAttributeValues)).not.toContain(null);
    }
    expect(items).toHaveLength(3);
  });

  it('copies typed telephones and the work email to the staff record only', () => {
    const telephones = [{ telephoneNumber: '980', telephoneNumberTypeDescriptor: 'mobile' as const }];
    const items = write({ telephones, emails: [{ address: 'home@x.test', type: 'home' }, { address: ' Work@X.test ', type: 'work' }] });
    expect(items.map((i) => i.Update.Key.entityKey)).toEqual(['PERSON#p1', 'STAFF#s1']);
    expect(set(items[1])).toMatchObject({ telephones, email: 'work@x.test', gsi2pk: expect.stringContaining('work@x.test') });
  });

  it('refuses to leave a staff record without a work email', () => {
    expect(() => write({ emails: [{ address: 'home@x.test', type: 'home' }] })).toThrow('work email');
  });
});
