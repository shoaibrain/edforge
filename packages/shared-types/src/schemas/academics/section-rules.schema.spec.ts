import {
  checkSectionRequestSchema,
  createSectionSchema,
  nextSectionIdentifier,
  sameSectionIdentifier,
  sectionAvailabilityQuerySchema,
  sectionMeetings,
  sectionRuleIssueSchema,
  updateSectionSchema,
} from './index';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const STAFF = '33333333-3333-4333-8333-333333333333';

describe('section meetings (ACAD-3.B09)', () => {
  it('reads a stored single period as that period on every school day', () => {
    expect(sectionMeetings({ classPeriodId: P1 }, [0, 1, 2])).toEqual([
      { dayOfWeek: 0, classPeriodId: P1 }, { dayOfWeek: 1, classPeriodId: P1 }, { dayOfWeek: 2, classPeriodId: P1 },
    ]);
  });

  it('prefers stored meetings, and is empty with neither', () => {
    expect(sectionMeetings({ classPeriodId: P1, meetings: [{ dayOfWeek: 3, classPeriodId: P2 }] }, [0, 1])).toEqual([{ dayOfWeek: 3, classPeriodId: P2 }]);
    expect(sectionMeetings({}, [0, 1])).toEqual([]);
  });

  it('takes meetings, staff with positions, environment and language on create and PATCH', () => {
    const fields = {
      meetings: [{ dayOfWeek: 0, classPeriodId: P1 }],
      staff: [{ staffId: STAFF, classroomPosition: 'TeacherOfRecord' }],
      educationalEnvironment: 'Laboratory',
      instructionLanguage: 'nep',
    };
    expect(updateSectionSchema.safeParse({ ...fields, effectiveDate: '2026-11-20' }).success).toBe(true);
    expect(createSectionSchema.shape.meetings.safeParse(fields.meetings).success).toBe(true);
    expect(updateSectionSchema.safeParse({ meetings: [{ dayOfWeek: 7, classPeriodId: P1 }] }).success).toBe(false);
    expect(updateSectionSchema.safeParse({ instructionLanguage: 'Nepali' }).success).toBe(false);
    expect(updateSectionSchema.safeParse({ staff: [{ staffId: STAFF, classroomPosition: 'Principal' }] }).success).toBe(false);
  });
});

describe('section identifiers (ACAD-3.B09)', () => {
  it('compares without case or surrounding spaces', () => {
    expect(sameSectionIdentifier(' 6a ', '6A')).toBe(true);
    expect(sameSectionIdentifier('1', '10')).toBe(false);
  });

  it('suggests the next free identifier as the classroom form does', () => {
    expect(nextSectionIdentifier(['6A', '6B'])).toBe('6C');
    expect(nextSectionIdentifier(['1', '2'])).toBe('3');
    expect(nextSectionIdentifier([])).toBe('A');
    expect(nextSectionIdentifier(['A', 'C'])).toBe('B');
  });
});

describe('section check contract (ACAD-3.B09)', () => {
  it('accepts a partial create draft and an update with its classroom', () => {
    expect(checkSectionRequestSchema.safeParse({ mode: 'create', section: { schoolId: STAFF, sectionNumber: 'A' } }).success).toBe(true);
    expect(checkSectionRequestSchema.safeParse({ mode: 'update', schoolId: STAFF, sectionId: P1, section: { effectiveDate: '2026-11-20' } }).success).toBe(true);
  });

  it('carries each clash with its day and period', () => {
    expect(sectionRuleIssueSchema.safeParse({
      code: 'SECTION_TEACHER_CLASH', severity: 'error', message: 'x', field: 'meetings',
      meta: { dayOfWeek: 1, classPeriodId: P1, staffId: STAFF, sectionId: P2 },
    }).success).toBe(true);
  });

  it('splits comma-separated staff ids in the availability query', () => {
    const parsed = sectionAvailabilityQuerySchema.parse({ schoolId: P1, academicYearId: P2, staffIds: `${STAFF}, ${P1}` });
    expect(parsed.staffIds).toEqual([STAFF, P1]);
  });
});
