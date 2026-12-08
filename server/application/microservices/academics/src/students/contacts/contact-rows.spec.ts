import { assertTransactionFits, associationChanged, changedFields, contactUpdate, familyUpdate, lookupItems, personChange } from './contact-rows';

const ctx = { tenantId: 't', userId: 'u' } as any;
const NOW = '2026-12-08T00:00:00.000Z';
const contact = { entityKey: 'CONTACT#c1', contactId: 'c1', firstName: 'Sita', lastName: 'Rai', version: 4 } as any;

describe('contact rows (#1625)', () => {
  it('a person change lists set and removed fields; child facts are not person fields', () => {
    const c = personChange({ firstName: 'Sita', lastName: 'Rai', phone: '1', employer: 'X' }, { firstName: 'Sita', lastName: 'Rai', phone: '2' });
    expect(c).toEqual({ set: { phone: '2' }, remove: ['employer'] });
    expect(changedFields(c)).toEqual(['employer', 'phone']);
    const g = { guardianId: 'g', relationship: 'mother', isPrimary: true, canPickup: true } as any;
    expect(associationChanged(g, { ...g, canPickup: false })).toBe(true);
    expect(associationChanged(g, { ...g, phone: '9' })).toBe(false);
  });

  it('a contact update is version-bound and re-keys its name index on a rename', () => {
    const u = contactUpdate('tbl', ctx, contact, { set: { lastName: 'Sharma' }, remove: ['employer'] }, NOW).Update!;
    expect(u.ConditionExpression).toBe('#version = :v');
    expect(u.ExpressionAttributeValues).toMatchObject({ ':v': 4, ':gsi1sk': 'CONTACT#SHARMA_SITA#c1' });
    expect(u.UpdateExpression).toContain('REMOVE #f_employer');
  });

  it('lookups follow phone and email changes', () => {
    const items = lookupItems('tbl', ctx, 'c1', { phone: '9801234567' }, { phone: '9801234567', email: 'A@x.com' }, NOW);
    expect(items).toEqual([{ Put: expect.objectContaining({ Item: expect.objectContaining({ entityKey: 'CONTACT_EMAIL#a@x.com#c1', kind: 'email' }) }) }]);
    expect(lookupItems('tbl', ctx, 'c1', { phone: '9801234567' }, {}, NOW)).toEqual([{ Delete: { TableName: 'tbl', Key: { tenantId: 't', entityKey: 'CONTACT_PHONE#9801234567#c1' } } }]);
  });

  it('a payer sync is bound to the family version and the payer still being this contact', () => {
    const u = familyUpdate('tbl', ctx, { entityKey: 'FAMILY#f1', version: 2 } as any, { primaryContact: { name: 'S R' } }, NOW, { payerContactId: 'c1' }).Update!;
    expect(u.ConditionExpression).toBe('version = :v AND payerContactId = :payer');
    expect(u.ExpressionAttributeValues).toMatchObject({ ':payer': 'c1', ':v': 2 });
  });

  it('a whole transaction over 100 operations is a clean 409', () => {
    expect(() => assertTransactionFits(100, 's1')).not.toThrow();
    expect(() => assertTransactionFits(101, 's1')).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'CONTACT_TOO_MANY_ROWS' }) }));
  });
});
