/** A department's subjects and the school's staff email domain. */
import { updateDepartmentSchema, updateSchoolConfigSchema } from '@aibrains/shared-types';
import { SchoolsService } from './schools.service';

const mapper = SchoolsService.prototype as unknown as {
  toDepartmentResponse(d: Record<string, unknown>): Record<string, unknown>;
  toConfigResponse(c: Record<string, unknown>): Record<string, unknown>;
};

describe('department subjects and staff email domain', () => {
  it('answers them when recorded and leaves them out when empty', () => {
    expect(mapper.toDepartmentResponse({ academicSubjects: ['mathematics'] })).toMatchObject({ academicSubjects: ['mathematics'] });
    expect(mapper.toDepartmentResponse({ academicSubjects: [] })).not.toHaveProperty('academicSubjects');
    expect(mapper.toConfigResponse({ staffEmailDomain: 'school.example' })).toMatchObject({ staffEmailDomain: 'school.example' });
    expect(mapper.toConfigResponse({ staffEmailDomain: '' })).not.toHaveProperty('staffEmailDomain');
  });

  it('takes a known subject and a bare domain, or an empty one to clear it', () => {
    expect(updateDepartmentSchema.safeParse({ academicSubjects: ['mathematics'] }).success).toBe(true);
    expect(updateDepartmentSchema.safeParse({ academicSubjects: ['Maths'] }).success).toBe(false);
    for (const ok of ['school.example', 'mail.school.edu.example', '']) {
      expect(updateSchoolConfigSchema.safeParse({ staffEmailDomain: ok }).success).toBe(true);
    }
    for (const bad of ['@school.example', 'school', 'a b.example', 'https://school.example']) {
      expect(updateSchoolConfigSchema.safeParse({ staffEmailDomain: bad }).success).toBe(false);
    }
  });
});
