import { BadRequestException } from '@nestjs/common';
import { sectionGradeLevel } from './sections.service';

describe('sectionGradeLevel (#1758)', () => {
  const multi = { gradeLevels: ['PG', 'NUR', 'LKG', 'UKG'] };

  it('accepts one of the course\'s grades, in the course\'s spelling', () => {
    expect(sectionGradeLevel(' lkg ', multi)).toBe('LKG');
  });

  it('refuses a grade the course does not list', () => {
    try {
      sectionGradeLevel('5', multi);
      fail('expected a refusal');
    } catch (e) {
      expect(e).toBeInstanceOf(BadRequestException);
      expect((e as BadRequestException).getResponse()).toMatchObject({ code: 'SECTION_GRADE_NOT_IN_COURSE', meta: { fields: ['gradeLevel'] } });
    }
  });

  it('defaults to a single-grade course\'s grade and leaves a multi-grade one unset', () => {
    expect(sectionGradeLevel(undefined, { gradeLevels: ['10'] })).toBe('10');
    expect(sectionGradeLevel(undefined, multi)).toBeUndefined();
    expect(sectionGradeLevel(undefined, null)).toBeUndefined();
  });
});
