/**
 * Curriculum single-subject rework — `subjectArea` (Ed-Fi V6 Core rollup) is now
 * OPTIONAL on create, because it is a derived projection of the granular
 * `academicSubject` (the archetype Edge). The "at least one of subjectArea /
 * academicSubject" invariant is enforced server-side (a zod .refine here would
 * make createCourseSchema a ZodEffects and break
 * `updateCourseSchema = createCourseSchema.partial().omit(...)`), so this spec
 * only pins the contract-level optionality.
 */

import {
  courseRequirementSchema,
  courseResponseSchema,
  createCourseSchema,
  deriveCourseRequirement,
  updateCourseSchema,
} from './course.schema';

const base = {
  schoolId: '11111111-1111-1111-1111-111111111111',
  courseCode: 'NCF-NEP-G45',
  courseName: 'Nepali',
  courseType: 'required' as const,
  credits: 4,
  typicalDuration: 'year' as const,
  gradeLevels: ['4', '5'],
};

describe('createCourseSchema — subjectArea optionality (single-subject rework)', () => {
  it('accepts a course with only the granular academicSubject (subjectArea omitted)', () => {
    const parsed = createCourseSchema.parse({ ...base, academicSubject: 'nepali' });
    expect(parsed.academicSubject).toBe('nepali');
    expect(parsed.subjectArea).toBeUndefined();
  });

  it('accepts a course with only the coarse subjectArea (back-compat)', () => {
    const parsed = createCourseSchema.parse({ ...base, subjectArea: 'world_languages' });
    expect(parsed.subjectArea).toBe('world_languages');
  });

  it('parses with neither at the schema level (the EITHER-OR invariant is server-enforced)', () => {
    expect(() => createCourseSchema.parse(base)).not.toThrow();
  });

  it('updateCourseSchema (partial) still derives cleanly from createCourseSchema', async () => {
    const { updateCourseSchema } = await import('./course.schema');
    expect(() => updateCourseSchema.parse({ courseName: 'Nepali (rev)' })).not.toThrow();
  });
});

describe('course requirement (ACAD-2.B05)', () => {
  it.each([
    [{ academicSubject: 'optional_computer_science', gradeLevels: ['6', '7', '8'] }, 'school_added'],
    [{ academicSubject: 'optional_mathematics', gradeLevels: ['9', '10'] }, 'optional'],
    [{ academicSubject: 'optional_economics', gradeLevels: ['8', '9'] }, 'optional'],
    [{ academicSubject: 'accounting', gradeLevels: ['Class 11'] }, 'optional'],
    [{ academicSubject: 'mathematics', courseType: 'elective' }, 'optional'],
    [{ academicSubject: 'science', courseType: 'enrichment' }, 'optional'],
    [{ academicSubject: 'english', courseType: 'required', gradeLevels: ['9'] }, 'compulsory'],
    [{ academicSubject: 'general_knowledge', gradeLevels: ['5'] }, 'school_added'],
    [{ academicSubject: 'moral_education', gradeLevels: ['9'] }, 'school_added'],
    [{ academicSubject: 'computer_science', gradeLevels: ['1', '10'] }, 'school_added'],
    [{ academicSubject: 'our_surroundings', gradeLevels: ['2'] }, 'compulsory'],
    [{ academicSubject: 'early_literacy', gradeLevels: ['LKG'] }, 'compulsory'],
    [{ courseType: 'honors' }, 'compulsory'],
    [{}, 'compulsory'],
  ])('derives %j as %s, as the tenant UI does', (course, expected) => {
    expect(deriveCourseRequirement(course)).toBe(expected);
  });

  it('is writable on create and update and present on the response', () => {
    expect(courseRequirementSchema.options).toEqual(['compulsory', 'optional', 'school_added']);
    expect(updateCourseSchema.safeParse({ requirement: 'school_added' }).success).toBe(true);
    expect(updateCourseSchema.safeParse({ requirement: 'required' }).success).toBe(false);
    expect(createCourseSchema.shape.requirement.isOptional()).toBe(true);
    expect(courseResponseSchema.shape.requirement.isOptional()).toBe(false);
  });
});
