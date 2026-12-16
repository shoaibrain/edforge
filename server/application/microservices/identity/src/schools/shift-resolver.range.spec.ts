/** FE#1254 — the shift-profile range query: real dates, in order, bounded, never mixed with `date`. */
import { BadRequestException } from '@nestjs/common';
import { SHIFT_PROFILE_RANGE_MAX_DAYS } from '@aibrains/shared-types';
import { rangeOf } from './shift-resolver.controller';

describe('rangeOf', () => {
  it('accepts a range up to the limit, inclusive', () => {
    expect(rangeOf('2026-12-13', '2026-12-19', undefined, undefined)).toEqual(['2026-12-13', '2026-12-19']);
    expect(rangeOf('2026-12-16', '2026-12-16', undefined, undefined)).toEqual(['2026-12-16', '2026-12-16']);
    expect(SHIFT_PROFILE_RANGE_MAX_DAYS).toBe(42);
    expect(rangeOf('2026-12-01', '2027-01-11', undefined, undefined)).toEqual(['2026-12-01', '2027-01-11']);
  });

  it.each([
    ['one day over the limit', '2026-12-01', '2027-01-12'],
    ['from after to', '2026-12-19', '2026-12-13'],
    ['a missing end', '2026-12-13', undefined],
    ['a date that does not exist', '2026-02-29', '2026-03-01'],
    ['a BS-looking date', '2083-09-01', 'x'],
  ])('refuses %s', (_name, from, to) => {
    expect(() => rangeOf(from, to, undefined, undefined)).toThrow(BadRequestException);
  });

  it('refuses a range mixed with date or gradeLevel', () => {
    expect(() => rangeOf('2026-12-13', '2026-12-19', '2026-12-13', undefined)).toThrow(BadRequestException);
    expect(() => rangeOf('2026-12-13', '2026-12-19', undefined, '5')).toThrow(BadRequestException);
  });
});
