import {
  notSchoolDayWarning,
  overlapWarnings,
  paperScheduleWarnings,
  shiftHoursWarning,
} from './exam-schedule-warnings';

describe('overlapWarnings', () => {
  const sitting = {
    sittingDate: '2025-05-12',
    startTime: '09:00',
    endTime: '10:30',
  };

  it('warns when another paper on the same date overlaps', () => {
    const result = overlapWarnings(sitting, [
      {
        examCourseId: 'course-1',
        courseName: 'Math',
        sittingDate: '2025-05-12',
        startTime: '10:00',
        endTime: '11:00',
      },
    ]);

    expect(result).toEqual([
      {
        code: 'PAPER_OVERLAP',
        message: 'Overlaps Math on 2025-05-12 (10:00-11:00)',
      },
    ]);
  });

  it('does not warn when the papers cover different grades (#1925), but does when a grade is shared or unknown', () => {
    const other = (gradeLevels?: string[]) => [{ examCourseId: 'x', courseName: 'English', sittingDate: '2025-05-12', startTime: '09:00', endTime: '10:30', gradeLevels }];
    expect(overlapWarnings(sitting, other(['6', '7']), undefined, ['4', '5'])).toEqual([]);
    expect(overlapWarnings(sitting, other(['5', '6']), undefined, ['4', '5'])).toHaveLength(1);
    expect(overlapWarnings(sitting, other(undefined), undefined, ['4', '5'])).toHaveLength(1);
    expect(overlapWarnings(sitting, other(['6']), undefined, [])).toHaveLength(1);
  });

  it('does not warn when ranges only touch at an end', () => {
    const result = overlapWarnings(sitting, [
      {
        examCourseId: 'course-2',
        courseName: 'History',
        sittingDate: '2025-05-12',
        startTime: '10:30',
        endTime: '11:30',
      },
    ]);

    expect(result).toEqual([]);
  });

  it('does not warn for another date', () => {
    const result = overlapWarnings(sitting, [
      {
        examCourseId: 'course-3',
        courseName: 'Science',
        sittingDate: '2025-05-13',
        startTime: '09:00',
        endTime: '10:30',
      },
    ]);

    expect(result).toEqual([]);
  });

  it('does not warn when either paper is missing start or end time', () => {
    const otherMissingTime = [
      {
        examCourseId: 'course-4',
        courseName: 'Art',
        sittingDate: '2025-05-12',
        startTime: '09:30',
        endTime: null,
      },
    ];

    expect(overlapWarnings(sitting, otherMissingTime)).toEqual([]);
    expect(
      overlapWarnings(
        { sittingDate: '2025-05-12', startTime: null, endTime: '10:30' },
        [
          {
            examCourseId: 'course-5',
            courseName: 'Music',
            sittingDate: '2025-05-12',
            startTime: '09:00',
            endTime: '10:00',
          },
        ],
      ),
    ).toEqual([]);
  });

  it('skips the paper identified by selfId', () => {
    const result = overlapWarnings(
      sitting,
      [
        {
          examCourseId: 'self',
          courseName: 'Math',
          sittingDate: '2025-05-12',
          startTime: '09:00',
          endTime: '10:00',
        },
      ],
      'self',
    );

    expect(result).toEqual([]);
  });
});

describe('notSchoolDayWarning', () => {
  const baseDay = {
    isInstructionalDay: false,
    bell: null,
    gradeBells: [],
  };

  it('warns when the calendar says the date is not instructional', () => {
    expect(notSchoolDayWarning('2025-05-12', baseDay)).toEqual({
      code: 'PAPER_NOT_SCHOOL_DAY',
      message: '2025-05-12 is not a school day on the school calendar',
    });
  });

  it('warns on a weekend, holiday or break even when an exam window marks it instructional', () => {
    for (const classification of ['weekend', 'holiday', 'vacation']) {
      expect(notSchoolDayWarning('2027-01-09', { ...baseDay, isInstructionalDay: true, classification })?.code).toBe('PAPER_NOT_SCHOOL_DAY');
    }
    expect(notSchoolDayWarning('2027-01-12', { ...baseDay, isInstructionalDay: true, classification: 'exam_day' })).toBeNull();
  });

  it('returns null when the date is instructional or the day is unknown', () => {
    expect(
      notSchoolDayWarning('2025-05-12', {
        ...baseDay,
        isInstructionalDay: true,
      }),
    ).toBeNull();
    expect(notSchoolDayWarning('2025-05-12', null)).toBeNull();
    expect(
      notSchoolDayWarning('2025-05-12', {
        ...baseDay,
        isInstructionalDay: null,
      }),
    ).toBeNull();
    expect(notSchoolDayWarning(null, baseDay)).toBeNull();
  });
});

describe('shiftHoursWarning', () => {
  const sittingDate = '2025-05-12';
  const baseDay = {
    isInstructionalDay: true,
    bell: {
      periods: [
        { startTime: '08:00', endTime: '12:00' },
        { startTime: '13:00', endTime: '17:00' },
      ],
    },
    gradeBells: [],
  };

  it('returns null when the sitting is inside school hours', () => {
    expect(
      shiftHoursWarning(
        { sittingDate, startTime: '09:00', endTime: '10:30' },
        ['G10'],
        baseDay,
      ),
    ).toBeNull();
  });

  it('warns when the sitting starts before the earliest start', () => {
    expect(
      shiftHoursWarning(
        { sittingDate, startTime: '07:30', endTime: '10:30' },
        ['G10'],
        baseDay,
      ),
    ).toEqual({
      code: 'PAPER_OUTSIDE_SHIFT_HOURS',
      message:
        '07:30-10:30 is outside the school hours 08:00-17:00 on 2025-05-12',
    });
  });

  it('warns when the sitting ends after the latest end', () => {
    expect(
      shiftHoursWarning(
        { sittingDate, startTime: '09:00', endTime: '17:30' },
        ['G10'],
        baseDay,
      ),
    ).toEqual({
      code: 'PAPER_OUTSIDE_SHIFT_HOURS',
      message:
        '09:00-17:30 is outside the school hours 08:00-17:00 on 2025-05-12',
    });
  });

  it('uses grade-specific bells when they match the exam grades', () => {
    const dayWithGradeBells = {
      isInstructionalDay: true,
      bell: {
        periods: [{ startTime: '08:00', endTime: '17:00' }],
      },
      gradeBells: [
        {
          gradeLevels: ['G10'],
          bell: {
            periods: [{ startTime: '09:00', endTime: '12:00' }],
          },
        },
        {
          gradeLevels: ['G11'],
          bell: {
            periods: [{ startTime: '13:00', endTime: '15:00' }],
          },
        },
      ],
    };

    expect(
      shiftHoursWarning(
        { sittingDate, startTime: '08:30', endTime: '10:00' },
        ['G10'],
        dayWithGradeBells,
      ),
    ).toEqual({
      code: 'PAPER_OUTSIDE_SHIFT_HOURS',
      message:
        '08:30-10:00 is outside the school hours 09:00-12:00 on 2025-05-12',
    });
  });

  it('returns null when there is no bell for the day or grade', () => {
    expect(
      shiftHoursWarning(
        { sittingDate, startTime: '07:00', endTime: '18:00' },
        ['G10'],
        {
          isInstructionalDay: true,
          bell: null,
          gradeBells: [],
        },
      ),
    ).toBeNull();
    expect(
      shiftHoursWarning(
        { sittingDate, startTime: '07:00', endTime: '18:00' },
        ['G10'],
        null,
      ),
    ).toBeNull();
  });
});

describe('paperScheduleWarnings', () => {
  it('concatenates overlap, non-school-day, and shift-hours warnings in that order', () => {
    const result = paperScheduleWarnings({
      sitting: {
        sittingDate: '2025-05-12',
        startTime: '08:00',
        endTime: '18:00',
      },
      examGrades: ['G10'],
      others: [
        {
          examCourseId: 'other',
          courseName: 'Chemistry',
          sittingDate: '2025-05-12',
          startTime: '08:30',
          endTime: '09:30',
        },
      ],
      day: {
        isInstructionalDay: false,
        bell: {
          periods: [{ startTime: '09:00', endTime: '17:00' }],
        },
        gradeBells: [],
      },
    });

    expect(result).toEqual([
      {
        code: 'PAPER_OVERLAP',
        message: 'Overlaps Chemistry on 2025-05-12 (08:30-09:30)',
      },
      {
        code: 'PAPER_NOT_SCHOOL_DAY',
        message: '2025-05-12 is not a school day on the school calendar',
      },
      {
        code: 'PAPER_OUTSIDE_SHIFT_HOURS',
        message:
          '08:00-18:00 is outside the school hours 09:00-17:00 on 2025-05-12',
      },
    ]);
  });
});
