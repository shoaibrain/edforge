/**
 * `validateBellSchedule` checks a bell schedule against the school's day:
 * at least one class block, none before the start or after the end. Class
 * blocks may be any length (#1638 B4).
 */

import { validateBellSchedule } from '../school-hours';
import type { SchoolHoursConfig, Period } from '../school-hours';

const SCHOOL_CONFIG: SchoolHoursConfig = {
  startTime: '08:00',
  endTime: '16:00',
  schoolDays: [1, 2, 3, 4, 5],
  periodDuration: 45,
};

describe('validateBellSchedule', () => {
  it('accepts class blocks of any length: 40 minutes beside a 45-minute default, and a 3-hour exam', () => {
    const mixed: Period[] = [
      { number: 1, startTime: '08:00', endTime: '08:40', type: 'class', label: 'P1' },
      { number: 2, startTime: '08:40', endTime: '09:25', type: 'class', label: 'P2' },
      { number: 3, startTime: '09:25', endTime: '09:45', type: 'break', label: 'Tiffin' },
      { number: 4, startTime: '09:45', endTime: '12:45', type: 'class', label: 'Exam' },
    ];
    expect(validateBellSchedule(mixed, SCHOOL_CONFIG)).toEqual([]);
  });

  it('refuses a first class block before the school start', () => {
    const early: Period[] = [{ number: 1, startTime: '07:00', endTime: '10:00', type: 'class', label: 'Morning Exam' }];
    expect(validateBellSchedule(early, SCHOOL_CONFIG).some((e) => e.includes('before school start time'))).toBe(true);
  });

  it('refuses a last class block after the school end', () => {
    const late: Period[] = [{ number: 1, startTime: '14:00', endTime: '18:00', type: 'class', label: 'Late Exam' }];
    expect(validateBellSchedule(late, SCHOOL_CONFIG).some((e) => e.includes('after school end time'))).toBe(true);
  });

  it('needs at least one class block', () => {
    const onlyBreaks: Period[] = [{ number: 1, startTime: '08:00', endTime: '09:00', type: 'break', label: 'Lunch' }];
    expect(validateBellSchedule(onlyBreaks, SCHOOL_CONFIG)).toContain('Bell schedule must have at least one class period');
  });
});
