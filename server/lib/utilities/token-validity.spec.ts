import { parseTokenValidityMinutes } from './token-validity';

describe('parseTokenValidityMinutes (CORE-9.B03)', () => {
  it('unset or empty keeps the default', () => {
    expect(parseTokenValidityMinutes(undefined)).toBeUndefined();
    expect(parseTokenValidityMinutes('  ')).toBeUndefined();
  });

  it('reads a whole number of minutes in Cognito\'s range', () => {
    expect(parseTokenValidityMinutes('15')).toBe(15);
    expect(parseTokenValidityMinutes('5')).toBe(5);
    expect(parseTokenValidityMinutes('1440')).toBe(1440);
  });

  it.each(['4', '1441', '15.5', 'fifteen', '-15'])('refuses %s', (raw) => {
    expect(() => parseTokenValidityMinutes(raw)).toThrow('CDK_PARAM_TOKEN_VALIDITY_MINUTES');
  });
});
