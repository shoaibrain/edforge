import { personLink } from './person-link';

const base = { table: 'identity', tenantId: 't1', personId: 'p1', now: '2027-01-02T00:00:00Z', by: 'admin' };

describe('personLink', () => {
  it('writes the person row and the id on each record', () => {
    const items = personLink({ ...base, userId: 'u1', staffId: 's1' });
    expect(items.map((i) => i.Update.Key.entityKey)).toEqual(['PERSON#p1', 'USER#u1', 'STAFF#s1']);
  });

  it('puts no name or other fact on the person', () => {
    const [person] = personLink({ ...base, userId: 'u1' });
    expect(person.Update.UpdateExpression).not.toMatch(/name|phone|birth|photo|email/i);
  });

  it('refuses a second login or staff record for one person', () => {
    const [person] = personLink({ ...base, userId: 'u1', staffId: 's1' });
    expect(person.Update.ConditionExpression).toBe(
      '(attribute_not_exists(userId) OR userId = :userId) AND (attribute_not_exists(staffId) OR staffId = :staffId)');
  });

  it('refuses a record that is missing or belongs to another person', () => {
    const [, login] = personLink({ ...base, userId: 'u1' });
    expect(login.Update.ConditionExpression).toBe(
      'attribute_exists(entityKey) AND (attribute_not_exists(personId) OR personId = :personId)');
  });

  it('declares every value it uses and no other', () => {
    for (const { Update } of [...personLink({ ...base, userId: 'u1' }), ...personLink({ ...base, staffId: 's1' })]) {
      const used = new Set(`${Update.UpdateExpression} ${Update.ConditionExpression}`.match(/:\w+/g));
      expect(Object.keys(Update.ExpressionAttributeValues).sort()).toEqual([...used].sort());
    }
  });

  it('needs a record to link', () => {
    expect(() => personLink(base)).toThrow();
  });
});
