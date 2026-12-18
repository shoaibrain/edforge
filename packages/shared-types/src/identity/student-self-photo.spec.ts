import { ageInYears, studentSelfPhotoUploadAllowed } from './student-self-photo';

describe('studentSelfPhotoUploadAllowed (#2200 Q16)', () => {
  const allowed = (enabled: boolean | undefined, birthDate: string | undefined, today = '2026-12-17') =>
    studentSelfPhotoUploadAllowed({ enabled, birthDate, today });

  it('is off unless the school turned it on', () => {
    expect(allowed(undefined, '2010-01-01')).toBe(false);
    expect(allowed(false, '2010-01-01')).toBe(false);
    expect(allowed(true, '2010-01-01')).toBe(true);
  });

  it('starts on the 13th birthday and ends the day before the 19th', () => {
    expect(allowed(true, '2013-12-18')).toBe(false);
    expect(allowed(true, '2013-12-17')).toBe(true);
    expect(allowed(true, '2007-12-18')).toBe(true);
    expect(allowed(true, '2007-12-17')).toBe(false);
  });

  it('fails closed on a missing, malformed or future birth date', () => {
    expect(allowed(true, undefined)).toBe(false);
    expect(allowed(true, '')).toBe(false);
    expect(allowed(true, '17/12/2010')).toBe(false);
    expect(allowed(true, '2010-13-01')).toBe(false);
    expect(allowed(true, '2030-01-01')).toBe(false);
  });

  it('ignores a time part and handles a 29 February birthday', () => {
    expect(allowed(true, '2010-06-01T00:00:00.000Z')).toBe(true);
    expect(ageInYears('2012-02-29', '2025-02-28')).toBe(12);
    expect(ageInYears('2012-02-29', '2025-03-01')).toBe(13);
  });
});
