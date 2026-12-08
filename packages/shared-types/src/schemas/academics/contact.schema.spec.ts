import { contactListQuerySchema, contactResponseSchema } from './contact.schema';
import { createFamilySchema, familyResponseSchema, updateFamilySchema } from './family.schema';
import { guardianSchema } from './student.schema';

const UUID = 'c1c1c1c1-0000-4000-8000-000000000001';

describe('contact schemas (#1625)', () => {
  it('the list query parses flags and refuses unknown modes', () => {
    expect(contactListQuerySchema.parse({ missingPhone: 'true', limit: '20', mode: 'candidateMatches' })).toEqual({ missingPhone: true, limit: 20, mode: 'candidateMatches' });
    expect(contactListQuerySchema.safeParse({ mode: 'merge' }).success).toBe(false);
    expect(contactListQuerySchema.safeParse({ familyId: 'not-a-uuid' }).success).toBe(false);
  });

  it('a projection entry needs no contactId; the response carries no isActive', () => {
    const dto = { key: 'k', source: 'projection', firstName: 'Sita', lastSurname: 'Rai', phones: [], emails: [], contactMasked: true, studentAssociations: [], familyIds: [], version: 0 };
    expect(contactResponseSchema.parse(dto)).toEqual(dto);
    expect(Object.keys(contactResponseSchema.shape)).not.toContain('isActive');
  });

  it('a guardian may name its contactId', () => {
    const g = { relationship: 'mother', firstName: 'S', lastName: 'R', contactId: UUID };
    expect(guardianSchema.safeParse(g).success).toBe(true);
    expect(guardianSchema.safeParse({ ...g, contactId: 'x' }).success).toBe(false);
  });
});

describe('family payer schemas (#1625)', () => {
  it('create takes a payerContactId instead of a typed primaryContact', () => {
    expect(createFamilySchema.safeParse({ schoolId: UUID, name: 'Rai family', payerContactId: UUID }).success).toBe(true);
    expect(createFamilySchema.safeParse({ schoolId: UUID, name: 'Rai family', primaryContact: { name: 'Sita Rai' } }).success).toBe(true);
  });

  it('update clears the payer only with an explicit null', () => {
    expect(updateFamilySchema.parse({ payerContactId: null })).toEqual({ payerContactId: null });
    expect(updateFamilySchema.safeParse({ payerContactId: 'x' }).success).toBe(false);
  });

  it('the response carries payerContactId', () => {
    expect(Object.keys(familyResponseSchema.shape)).toContain('payerContactId');
  });
});
