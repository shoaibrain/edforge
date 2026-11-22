import { applyMeetingChange, applyStaffChange, currentStaff, meetingIssues, resolveStaff, teacherIdsOf } from './section-staff';

const P1 = 'p1';
const P2 = 'p2';

describe('classroom staff positions (ACAD-3.B09)', () => {
  it('reads a classroom saved before positions as its teacher of record and assistants', () => {
    expect(currentStaff({ primaryTeacherId: 't1', coTeacherIds: ['t2'] })).toEqual([
      { staffId: 't1', classroomPosition: 'TeacherOfRecord' },
      { staffId: 't2', classroomPosition: 'AssistantTeacher' },
    ]);
  });

  it('keeps the teacher id fields in step with staff[]', () => {
    expect(teacherIdsOf([
      { staffId: 't2', classroomPosition: 'SupportTeacher' },
      { staffId: 't1', classroomPosition: 'TeacherOfRecord' },
    ])).toEqual({ primaryTeacherId: 't1', coTeacherIds: ['t2'] });
  });

  it('refuses a staff list without exactly one teacher of record, with repeats, or naming someone else as primary', () => {
    const codes = (input: Parameters<typeof resolveStaff>[0]) => resolveStaff(input).issues.map((i) => i.code);
    expect(codes({ staff: [{ staffId: 't1', classroomPosition: 'AssistantTeacher' }] })).toEqual(['SECTION_TEACHER_OF_RECORD_REQUIRED']);
    expect(codes({ staff: [{ staffId: 't1', classroomPosition: 'TeacherOfRecord' }, { staffId: 't1', classroomPosition: 'SupportTeacher' }] }))
      .toEqual(['SECTION_STAFF_DUPLICATE']);
    expect(codes({ staff: [{ staffId: 't1', classroomPosition: 'TeacherOfRecord' }], primaryTeacherId: 't9', coTeacherIds: ['t3'] }))
      .toEqual(['SECTION_STAFF_CONFLICT']);
    expect(codes({ staff: [{ staffId: 't1', classroomPosition: 'TeacherOfRecord' }], primaryTeacherId: 't1', coTeacherIds: [] })).toEqual([]);
  });

  it('builds staff from the teacher id fields, keeping positions already held', () => {
    const existing = [
      { staffId: 't1', classroomPosition: 'TeacherOfRecord' as const },
      { staffId: 't2', classroomPosition: 'SupportTeacher' as const },
    ];
    expect(resolveStaff({ coTeacherIds: ['t2', 't3'] }, existing).staff).toEqual([
      { staffId: 't1', classroomPosition: 'TeacherOfRecord' },
      { staffId: 't2', classroomPosition: 'SupportTeacher' },
      { staffId: 't3', classroomPosition: 'AssistantTeacher' },
    ]);
    expect(resolveStaff({ primaryTeacherId: 't1', coTeacherIds: ['t1'] }).legacyDuplicates).toEqual(['t1']);
    expect(resolveStaff({}, existing).staff).toEqual(existing);
  });
});

describe('dated staff history (ACAD-3.B09, #1264.4)', () => {
  const now = [
    { staffId: 't1', classroomPosition: 'TeacherOfRecord' as const },
    { staffId: 't2', classroomPosition: 'AssistantTeacher' as const, beginDate: '2026-04-14' },
  ];

  it('ends a replaced assignment the day before the change and begins the new one on it', () => {
    const next = [{ staffId: 't3', classroomPosition: 'TeacherOfRecord' as const }, { staffId: 't2', classroomPosition: 'AssistantTeacher' as const }];
    expect(applyStaffChange(now, next, [], '2026-11-01')).toEqual({
      changed: true,
      staff: [{ staffId: 't3', classroomPosition: 'TeacherOfRecord', beginDate: '2026-11-01' }, now[1]],
      staffHistory: [{ staffId: 't1', classroomPosition: 'TeacherOfRecord', endDate: '2026-10-31' }],
    });
  });

  it('a position change ends the old position and begins the new one', () => {
    const next = [now[0], { staffId: 't2', classroomPosition: 'SupportTeacher' as const }];
    const out = applyStaffChange(now, next, [], '2026-11-01');
    expect(out.staffHistory).toEqual([{ ...now[1], endDate: '2026-10-31' }]);
    expect(out.staff[1]).toEqual({ staffId: 't2', classroomPosition: 'SupportTeacher', beginDate: '2026-11-01' });
  });

  it('an assignment that began on or after the change date never applied and leaves no history', () => {
    const out = applyStaffChange(now, [now[0]], [], '2026-04-14');
    expect(out.staffHistory).toEqual([]);
  });

  it('no change keeps everything', () => {
    expect(applyStaffChange(now, [...now].reverse(), [], '2026-11-01').changed).toBe(false);
  });
});

describe('timetable changes (ACAD-3.B09)', () => {
  it('replaces meetings from the change date and keeps the old timetable as history', () => {
    const out = applyMeetingChange({ classPeriodId: P1 }, { meetings: [{ dayOfWeek: 0, classPeriodId: P2 }] }, '2026-11-01');
    expect(out).toEqual({
      changed: true,
      meetings: [{ dayOfWeek: 0, classPeriodId: P2 }],
      classPeriodId: P1,
      meetingsBeginDate: '2026-11-01',
      meetingHistory: [{ meetings: [], classPeriodId: P1, endDate: '2026-10-31' }],
    });
  });

  it('a different single period alone replaces stored meetings, as the form sends it', () => {
    const out = applyMeetingChange({ classPeriodId: P1, meetings: [{ dayOfWeek: 1, classPeriodId: P1 }] }, { classPeriodId: P2 }, '2026-11-01');
    expect(out.meetings).toEqual([]);
    expect(out.classPeriodId).toBe(P2);
  });

  it('the same period sent again is no change', () => {
    const existing = { classPeriodId: P1, meetings: [{ dayOfWeek: 1, classPeriodId: P1 }] };
    expect(applyMeetingChange(existing, { classPeriodId: P1 }, '2026-11-01').changed).toBe(false);
  });

  it('refuses a repeated meeting and a meeting on a closed day', () => {
    expect(meetingIssues([{ dayOfWeek: 6, classPeriodId: P1 }, { dayOfWeek: 6, classPeriodId: P1 }], [0, 1, 2, 3, 4, 5]).map((i) => i.code))
      .toEqual(['SECTION_MEETING_NOT_SCHOOL_DAY', 'SECTION_MEETING_DUPLICATE', 'SECTION_MEETING_NOT_SCHOOL_DAY']);
  });
});
