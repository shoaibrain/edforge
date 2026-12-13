import 'reflect-metadata';
import { blockKeepsSchoolDay } from './calendar-block.service';

describe('blockKeepsSchoolDay (validation F-09)', () => {
  it('closes the day for holidays, breaks and other closures', () => {
    for (const t of ['holiday', 'break', 'non_instructional_day', 'student_holiday', 'weather_day', 'teacher_only', 'in_service', 'other']) {
      expect([t, blockKeepsSchoolDay(t, false)]).toEqual([t, false]);
    }
  });

  it('keeps a school day for events, monthly tests and short days held on school days', () => {
    for (const t of ['school_program', 'monthly_test', 'early_release', 'late_start']) {
      expect([t, blockKeepsSchoolDay(t, false)]).toEqual([t, true]);
      expect([t, blockKeepsSchoolDay(t, true)]).toEqual([t, false]);
    }
  });

  it('exam windows and make-up days are school days even on the weekly day off', () => {
    expect(blockKeepsSchoolDay('exam_window', true)).toBe(true);
    expect(blockKeepsSchoolDay('make_up_day', true)).toBe(true);
  });
});
