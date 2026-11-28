import { PABSON_COURSE_CATALOG } from '../../archetype/pabson-courses';
import { ACADEMIC_SUBJECT_DESCRIPTORS } from '../../descriptors/academic-subject';
import { courseTypeSchema } from './course.schema';
import {
  COURSE_CODE_SUBJECT_MNEMONIC,
  COURSE_ERROR_HTTP_STATUS,
  allowedCreditTypes,
  courseCodeAvailabilityQuerySchema,
  courseErrorCodeSchema,
  courseImpactResponseSchema,
  courseRuleIssueSchema,
  courseWriteResponseSchema,
  defaultCreditType,
  gradesNotIn,
  gradesOutsideBand,
  isGradeInList,
  isSameGrade,
  subjectGradeBand,
  suggestCourseCode,
  validateCourseRequestSchema,
  validateCourseResponseSchema,
} from './course-rules.schema';

const SCHOOL = '11111111-1111-1111-1111-111111111111';
const COURSE = '22222222-2222-2222-2222-222222222222';
const OTHER = '33333333-3333-3333-3333-333333333333';

describe('courseRuleIssueSchema', () => {
  it('accepts every blocking code with its meta', () => {
    const issues = [
      { code: 'COURSE_CODE_TAKEN', meta: { existingCourseId: COURSE, suggestion: 'MATH-101-2' } },
      { code: 'COURSE_GRADE_NOT_OFFERED', meta: { grades: ['11'] } },
      { code: 'COURSE_GRADE_HAS_SECTIONS', meta: { grades: [{ grade: '7', sectionCount: 2 }] } },
      { code: 'COURSE_PREREQ_CYCLE', meta: { cycle: ['NCF-MATH-G68', 'NCF-MATH-G45', 'NCF-MATH-G68'] } },
      { code: 'COURSE_PREREQ_COREQ_OVERLAP', meta: { courseIds: [OTHER] } },
      {
        code: 'COURSE_CREDIT_TYPE_MISMATCH',
        meta: { courseType: 'ap', creditType: 'honors', allowed: ['ap'] },
      },
      { code: 'COURSE_HAS_ACTIVE_SECTIONS', meta: { sectionCount: 3 } },
      { code: 'SECTION_STUDENT_GRADE_NOT_IN_COURSE', meta: { studentGrade: '9', courseGrades: ['6', '7', '8'] } },
    ];
    for (const issue of issues) {
      expect(() => courseRuleIssueSchema.parse({ ...issue, severity: 'error', message: 'x' })).not.toThrow();
    }
    expect(issues.map((i) => i.code).sort()).toEqual([...courseErrorCodeSchema.options].sort());
  });

  it('accepts both warning codes with their meta', () => {
    expect(() =>
      courseRuleIssueSchema.parse({
        code: 'COURSE_POSSIBLE_DUPLICATE',
        severity: 'warning',
        field: 'courseName',
        message: 'Two courses already look like this one.',
        meta: {
          matches: [{ courseId: COURSE, courseCode: 'MATH-101', courseName: 'Algebra I', gradeLevels: ['6', '7'] }],
        },
      }),
    ).not.toThrow();
    expect(() =>
      courseRuleIssueSchema.parse({
        code: 'COURSE_GRADE_OUTSIDE_BAND',
        severity: 'warning',
        field: 'gradeLevels',
        message: 'Physics is taught in Grades 11–12.',
        meta: { academicSubject: 'physics', band: ['11', '12'], outside: ['7'] },
      }),
    ).not.toThrow();
  });

  it('refuses a meta that does not belong to the code', () => {
    expect(() =>
      courseRuleIssueSchema.parse({
        code: 'COURSE_CODE_TAKEN',
        severity: 'error',
        message: 'x',
        meta: { grades: ['7'] },
      }),
    ).toThrow();
  });

  it('refuses a warning code marked as an error', () => {
    expect(() =>
      courseRuleIssueSchema.parse({
        code: 'COURSE_POSSIBLE_DUPLICATE',
        severity: 'error',
        message: 'x',
        meta: { matches: [{ courseId: COURSE, courseCode: 'A1', courseName: 'A', gradeLevels: ['6'] }] },
      }),
    ).toThrow();
  });

  it('only uses 409 for a taken code', () => {
    const conflicts = Object.entries(COURSE_ERROR_HTTP_STATUS).filter(([, status]) => status === 409);
    expect(conflicts).toEqual([['COURSE_CODE_TAKEN', 409]]);
  });
});

describe('validateCourseRequestSchema', () => {
  it('accepts a partial create draft that names the school at the top level', () => {
    const parsed = validateCourseRequestSchema.parse({
      mode: 'create',
      schoolId: SCHOOL,
      course: { courseName: 'Algebra I', gradeLevels: ['6', '7'] },
    });
    expect(parsed.mode).toBe('create');
  });

  it('refuses a create draft without a top-level school', () => {
    expect(() =>
      validateCourseRequestSchema.parse({ mode: 'create', course: { schoolId: SCHOOL, courseName: 'Algebra I' } }),
    ).toThrow();
  });

  it('refuses a create draft whose course names another school', () => {
    expect(() =>
      validateCourseRequestSchema.parse({ mode: 'create', schoolId: SCHOOL, course: { schoolId: COURSE } }),
    ).toThrow(/must match schoolId/);
    expect(
      validateCourseRequestSchema.parse({ mode: 'create', schoolId: SCHOOL, course: { schoolId: SCHOOL } }).mode,
    ).toBe('create');
  });

  it('refuses an update without the school', () => {
    expect(() =>
      validateCourseRequestSchema.parse({ mode: 'update', courseId: COURSE, course: { courseName: 'Algebra I' } }),
    ).toThrow();
  });

  it('accepts an update and drops a sent course code', () => {
    const parsed = validateCourseRequestSchema.parse({
      mode: 'update',
      schoolId: SCHOOL,
      courseId: COURSE,
      course: { courseName: 'Algebra I', courseCode: 'NEW-CODE' },
    });
    expect(parsed.mode === 'update' && 'courseCode' in parsed.course).toBe(false);
  });

  it('still applies field rules to a draft', () => {
    expect(() =>
      validateCourseRequestSchema.parse({ mode: 'create', schoolId: SCHOOL, course: { credits: 15 } }),
    ).toThrow();
    expect(() =>
      validateCourseRequestSchema.parse({ mode: 'create', schoolId: SCHOOL, course: { courseCode: 'MATH 08476' } }),
    ).toThrow();
  });
});

describe('response and query schemas', () => {
  it('parses an empty validate result', () => {
    expect(validateCourseResponseSchema.parse({ errors: [], warnings: [] })).toEqual({ errors: [], warnings: [] });
  });

  it('applies the course code rule to the availability query', () => {
    expect(() => courseCodeAvailabilityQuerySchema.parse({ schoolId: SCHOOL, code: 'NCF-OCS-G68' })).not.toThrow();
    expect(() => courseCodeAvailabilityQuerySchema.parse({ schoolId: SCHOOL, code: 'MATH 08476' })).toThrow();
  });

  it('parses an impact result', () => {
    expect(() =>
      courseImpactResponseSchema.parse({
        activeSectionCount: 3,
        activeSectionsByGrade: [{ grade: '7', sectionCount: 1 }],
        examCount: 2,
        timetableSlots: 18,
      }),
    ).not.toThrow();
  });
});

describe('allowedCreditTypes / defaultCreditType (rule 5)', () => {
  it.each([
    ['honors', ['honors', 'academic']],
    ['ap', ['ap']],
    ['ib', ['ib']],
    ['dual_enrollment', ['dual_enrollment']],
    ['elective', ['elective', 'academic']],
    ['required', ['academic', 'elective']],
    ['enrichment', ['academic', 'elective']],
    ['remedial', ['academic', 'elective']],
    ['vocational', ['academic', 'elective']],
  ] as const)('%s allows %j', (courseType, allowed) => {
    expect(allowedCreditTypes(courseType)).toEqual(allowed);
  });

  it('covers every course type and defaults to the first allowed', () => {
    for (const courseType of courseTypeSchema.options) {
      expect(defaultCreditType(courseType)).toBe(allowedCreditTypes(courseType)[0]);
    }
  });

  it('refuses AP with honors credit', () => {
    expect(allowedCreditTypes('ap')).not.toContain('honors');
  });
});

describe('subjectGradeBand / gradesOutsideBand (rule 7)', () => {
  it('reads PABSON bands from the catalog', () => {
    expect(subjectGradeBand('mathematics', 'PABSON')).toEqual(['4', '5', '6', '7', '8', '9', '10']);
    expect(subjectGradeBand('optional_computer_science', 'PABSON')).toEqual(['6', '7', '8', '9', '10']);
    expect(subjectGradeBand('optional_mathematics', 'PABSON')).toEqual(['9', '10']);
    expect(subjectGradeBand('environment_population_health', 'PABSON')).toEqual(['4', '5', '6', '7', '8']);
  });

  it('places NEB science-stream subjects in Grades 11–12', () => {
    expect(subjectGradeBand('physics', 'PABSON')).toEqual(['11', '12']);
  });

  it('has no band for a GENERIC school or an unknown archetype', () => {
    expect(subjectGradeBand('physics', 'GENERIC')).toBeNull();
    expect(subjectGradeBand('physics', undefined)).toBeNull();
  });

  it('has no band for a local subject', () => {
    expect(subjectGradeBand('local_subject', 'PABSON')).toBeNull();
  });

  it.each(['general_knowledge', 'moral_education', 'computer_science', 'early_literacy', 'our_surroundings'] as const)(
    'has no band for %s',
    (academicSubject) => {
      expect(subjectGradeBand(academicSubject, 'PABSON')).toBeNull();
    },
  );

  it('flags Physics in Grade 7 for a PABSON school', () => {
    expect(gradesOutsideBand(['7'], subjectGradeBand('physics', 'PABSON')!)).toEqual(['7']);
  });

  it('reads the school’s own labels and returns them as written', () => {
    const band = subjectGradeBand('optional_mathematics', 'PABSON')!;
    expect(gradesOutsideBand(['Class 8', 'Class 9', '10'], band)).toEqual(['Class 8']);
  });

  it('leaves out labels that map to no canonical grade', () => {
    expect(gradesOutsideBand(['Nursery', 'KG-1'], ['9', '10'])).toEqual([]);
  });
});

describe('grade matching (rule 1, enrollment)', () => {
  it('matches the same label regardless of case and spaces', () => {
    expect(isSameGrade(' lkg ', 'LKG')).toBe(true);
  });

  it('matches labels that resolve to the same canonical grade', () => {
    expect(isSameGrade('Class 7', '7')).toBe(true);
    expect(isSameGrade('Grade 7', 'Class 8')).toBe(false);
  });

  it('keeps grades that share a reporting band apart', () => {
    // PG and NUR both report as ECD, but a school keeps them as separate grades.
    expect(isSameGrade('PG', 'NUR')).toBe(false);
    expect(isSameGrade('LKG', 'UKG')).toBe(false);
    expect(isSameGrade('NUR', 'nur')).toBe(true);
  });

  it('does not match unknown labels unless written the same', () => {
    expect(isSameGrade('KG-1', 'KG-2')).toBe(false);
    expect(isSameGrade('KG-1', 'kg-1')).toBe(true);
  });

  it('lists the grades a school does not offer, as written', () => {
    expect(gradesNotIn(['Class 6', '7', '11'], ['6', '7', '8'])).toEqual(['11']);
  });

  it('checks a student grade against a course', () => {
    expect(isGradeInList('Class 9', ['6', '7', '8'])).toBe(false);
    expect(isGradeInList('Class 7', ['6', '7', '8'])).toBe(true);
  });
});

describe('suggestCourseCode', () => {
  it('matches the catalog codes for every catalog template', () => {
    for (const template of PABSON_COURSE_CATALOG) {
      expect(
        suggestCourseCode({
          academicSubject: template.academicSubject,
          gradeLevels: template.gradeLevels,
          curriculumRef: template.curriculumRef,
        }),
      ).toBe(template.code);
    }
  });

  it('has a mnemonic for every academic subject', () => {
    expect(Object.keys(COURSE_CODE_SUBJECT_MNEMONIC).sort()).toEqual([...ACADEMIC_SUBJECT_DESCRIPTORS].sort());
  });

  it('suggests NCF-OCS-G68 for Computer Science in Grades 6–8', () => {
    expect(
      suggestCourseCode({
        academicSubject: 'optional_computer_science',
        gradeLevels: ['8', '6', '7'],
        curriculumRef: 'CDC_NCF_2076',
      }),
    ).toBe('NCF-OCS-G68');
  });

  it('uses the canonical grade for a school’s own labels', () => {
    expect(
      suggestCourseCode({ academicSubject: 'mathematics', gradeLevels: ['Class 6', 'Class 7'], curriculumRef: 'CDC_NCF_2076' }),
    ).toBe('NCF-MATH-G67');
    expect(suggestCourseCode({ academicSubject: 'english', gradeLevels: ['PG', 'NUR'] })).toBe('ENG-GECD');
  });

  it('uses one grade alone and no prefix without a curriculum', () => {
    expect(suggestCourseCode({ academicSubject: 'science', gradeLevels: ['7'] })).toBe('SCI-G7');
  });

  it('returns the subject alone before grades are picked, and null without a subject', () => {
    expect(suggestCourseCode({ academicSubject: 'nepali', curriculumRef: 'CDC_NCF_2076' })).toBe('NCF-NEP');
    expect(suggestCourseCode({ gradeLevels: ['6'] })).toBeNull();
  });

  it('always satisfies the course code rule', () => {
    const code = suggestCourseCode({
      academicSubject: 'optional_mathematics',
      gradeLevels: ['Year Nine Extended', 'Year Ten Extended'],
      curriculumRef: 'CAMBRIDGE_IGCSE',
    })!;
    expect(code.length).toBeLessThanOrEqual(20);
    expect(code).toMatch(/^[A-Z0-9_-]{2,20}$/i);
    expect(code.endsWith('-')).toBe(false);
  });
});

describe('courseWriteResponseSchema (ACAD-2.B03)', () => {
  const saved = {
    courseId: COURSE, schoolId: SCHOOL, tenantId: 't', courseCode: 'MATH-101', courseName: 'Algebra I', gradeLevels: ['9'],
    credits: 1, subjectArea: 'mathematics', courseType: 'required', requirement: 'compulsory', typicalDuration: 'year', isActive: true, archived: false,
    createdAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z',
  };

  it('is the saved course, with or without warnings', () => {
    expect(courseWriteResponseSchema.safeParse(saved).success).toBe(true);
    expect(courseWriteResponseSchema.safeParse({
      ...saved,
      warnings: [{
        code: 'COURSE_POSSIBLE_DUPLICATE', severity: 'warning', message: 'x',
        meta: { matches: [{ courseId: OTHER, courseCode: 'MATH-102', courseName: 'Algebra I', gradeLevels: ['9'] }] },
      }],
    }).success).toBe(true);
  });
});
