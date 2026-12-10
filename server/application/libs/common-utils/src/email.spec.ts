import { isDeliverableEmail, isPlaceholderEmail, normaliseEmail } from './email';

describe('email', () => {
  it('normaliseEmail trims and lower-cases', () => {
    expect(normaliseEmail('  Asha@School.EDU.np ')).toBe('asha@school.edu.np');
    expect(normaliseEmail('   ')).toBeUndefined();
  });

  it.each([
    ['tch004.binod.sah@pending.edforge.invalid', true],
    ['X@PENDING.EDFORGE.INVALID ', true],
    ['someone@anything.invalid', true],
    ['asha@school.edu.np', false],
    ['invalid@school.edu.np', false],
    ['smoke@example.test', false],
    ['not-an-email', false],
    [undefined, false],
  ])('isPlaceholderEmail(%p) is %p', (email, expected) => {
    expect(isPlaceholderEmail(email)).toBe(expected);
  });

  it.each([
    ['asha@school.edu.np', true],
    ['smoke@example.test', true],
    ['tch004.binod.sah@pending.edforge.invalid', false],
    ['not-an-email', false],
    ['@school.edu.np', false],
    ['asha@', false],
    ['', false],
    [null, false],
  ])('isDeliverableEmail(%p) is %p', (email, expected) => {
    expect(isDeliverableEmail(email)).toBe(expected);
  });
});
