import { NotFoundException } from '@nestjs/common';
import { assertStudentInSchool } from './student-school';

describe('assertStudentInSchool', () => {
  it('passes a student of this school', () => {
    expect(() => assertStudentInSchool({ schoolId: 'school-x' }, 's-1', 'school-x')).not.toThrow();
  });

  it('refuses a student academics places at another school, with STUDENT_NOT_IN_SCHOOL', () => {
    let error: unknown;
    try {
      assertStudentInSchool({ schoolId: 'school-y' }, 's-1', 'school-x');
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).getResponse()).toMatchObject({ code: 'STUDENT_NOT_IN_SCHOOL' });
  });

  it('leaves the decision to the caller when academics reports no school', () => {
    expect(() => assertStudentInSchool({}, 's-1', 'school-x')).not.toThrow();
    expect(() => assertStudentInSchool(null, 's-1', 'school-x')).not.toThrow();
  });
});
