/**
 * R4B-6 — every address contract carries an optional landmark, and (#498) a
 * ward within a municipality anchors an address with no street.
 */
import { addressSchema } from '../common';
import { staffAddressSchema } from '../identity/staff.schema';
import { userAddressSchema } from '../identity/user.schema';
import { contactResponseSchema } from '../academics/contact.schema';

describe('landmark on every address contract', () => {
  it.each([
    ['addressSchema (student/guardian/family/contact)', addressSchema, { street1: 'Tole 3' }],
    ['staffAddressSchema', staffAddressSchema, {}],
    ['userAddressSchema', userAddressSchema, {}],
  ])('%s keeps a trimmed landmark and caps it at 120', (_name, schema, base) => {
    const ok = (schema as any).safeParse({ ...base, landmark: '  Opposite the ward office  ' });
    expect(ok.success).toBe(true);
    expect(ok.data.landmark).toBe('Opposite the ward office');
    expect((schema as any).safeParse({ ...base, landmark: 'x'.repeat(121) }).success).toBe(false);
  });

  it('the contact response keeps an address landmark', () => {
    const address = contactResponseSchema.shape.address.parse({ wardNumber: '9', municipality: 'Godawari', landmark: 'Near the temple' });
    expect(address?.landmark).toBe('Near the temple');
  });
});

describe('#498 — the ward anchors a Nepal address', () => {
  it('accepts ward + municipality + landmark with no street', () => {
    const r = addressSchema.safeParse({ wardNumber: '9', municipality: 'Godawari', district: 'Lalitpur', province: 'Bagmati', landmark: 'Behind the school' });
    expect(r.success).toBe(true);
  });

  it('still refuses a started address with neither a street nor ward + municipality', () => {
    expect(addressSchema.safeParse({ wardNumber: '9', district: 'Lalitpur' }).success).toBe(false);
    expect(addressSchema.safeParse({ landmark: 'Near the temple' }).success).toBe(false);
  });

  it('accepts the Nepal fields on the user address', () => {
    const r = userAddressSchema.safeParse({ province: 'Bagmati', district: 'Lalitpur', municipality: 'Godawari', wardNumber: '9' });
    expect(r.success).toBe(true);
    expect(r.success && r.data).toMatchObject({ province: 'Bagmati', district: 'Lalitpur', municipality: 'Godawari', wardNumber: '9' });
    expect(userAddressSchema.safeParse({ wardNumber: '12345678901' }).success).toBe(false);
    expect(userAddressSchema.safeParse({ municipality: 'a'.repeat(101) }).success).toBe(false);
  });
});
