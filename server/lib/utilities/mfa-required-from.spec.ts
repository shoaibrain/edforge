import { parseMfaRequiredFrom } from './mfa-required-from';

describe('parseMfaRequiredFrom (CORE-9.B05)', () => {
  it('unset or empty means no requirement', () => {
    expect(parseMfaRequiredFrom(undefined)).toBeUndefined();
    expect(parseMfaRequiredFrom(' ')).toBeUndefined();
  });

  it('reads a calendar date', () => {
    expect(parseMfaRequiredFrom('2027-01-15')).toBe('2027-01-15');
    expect(parseMfaRequiredFrom(' 2028-02-29 ')).toBe('2028-02-29');
  });

  it.each(['2027-02-30', '2027-1-5', '15/01/2027', '2027-01-15T00:00:00Z', 'soon'])('refuses %s', (raw) => {
    expect(() => parseMfaRequiredFrom(raw)).toThrow('CDK_PARAM_TENANT_ADMIN_MFA_REQUIRED_FROM');
  });
});
