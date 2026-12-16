/**
 * #1966 — times are ordered and compared as strings, so a one-digit hour is
 * stored padded: `9:00` would otherwise sort after `10:00`.
 */
import { timeSchema } from '../common';
import { classPeriodSchema } from '../identity/bell-schedule.schema';

describe('timeSchema', () => {
  it.each([
    ['9:00', '09:00'],
    ['0:05', '00:05'],
    ['09:00', '09:00'],
    ['23:59', '23:59'],
  ])('stores %s as %s', (input, stored) => {
    expect(timeSchema.parse(input)).toBe(stored);
  });

  it.each(['24:00', '9:60', '900', '09:0', ' 9:00', '9:00 AM', ''])('refuses %j', (input) => {
    expect(timeSchema.safeParse(input).success).toBe(false);
  });

  it('keeps padded times in string order', () => {
    const sorted = ['10:00', '9:00', '8:30'].map((t) => timeSchema.parse(t)).sort();
    expect(sorted).toEqual(['08:30', '09:00', '10:00']);
  });

  it('pads the times of a bell schedule block', () => {
    const block = classPeriodSchema.parse({ classPeriodName: 'Period 1', periodNumber: 1, startTime: '9:00', endTime: '9:45', durationMinutes: 45 });
    expect([block.startTime, block.endTime]).toEqual(['09:00', '09:45']);
  });
});
