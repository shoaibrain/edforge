import {
  STUDENT_LIST_INCLUDES,
  STUDENT_SENSITIVE_LIST_FIELDS,
  studentListAttendanceRateSchema,
  studentListIncludeSchema,
  studentListItemLimitedSchema,
  studentListItemSchema,
  studentListSectionSchema,
} from './student.schema';

describe('studentListItemLimitedSchema (CORE-2.B00, POL-13)', () => {
  it('is the list item without the sensitive fields', () => {
    const full = Object.keys(studentListItemSchema.shape);
    const limited = Object.keys(studentListItemLimitedSchema.shape);
    expect(full.filter((k) => !limited.includes(k)).sort()).toEqual([...STUDENT_SENSITIVE_LIST_FIELDS].sort());
  });

  it('retains optional sections and attendanceRate enrichments on both full and limited schemas', () => {
    expect(STUDENT_LIST_INCLUDES).toEqual(['sections', 'attendanceRate', 'documents', 'classSection']);
    expect(studentListIncludeSchema.safeParse('sections').success).toBe(true);
    expect(studentListIncludeSchema.safeParse('attendanceRate').success).toBe(true);
    expect(studentListIncludeSchema.safeParse('unknown').success).toBe(false);

    expect(
      studentListSectionSchema.safeParse({
        sectionId: '11111111-1111-1111-1111-111111111111',
        sectionName: 'Class 5 A',
        sectionNumber: '001',
        courseId: '22222222-2222-2222-2222-222222222222',
      }).success,
    ).toBe(true);

    expect(
      studentListAttendanceRateSchema.safeParse({
        studentId: '11111111-1111-1111-1111-111111111111',
        presentDays: 18.5,
        recordedDays: 20,
        rate: 92.5,
      }).success,
    ).toBe(true);
    expect(
      studentListAttendanceRateSchema.safeParse({
        studentId: '11111111-1111-1111-1111-111111111111',
        presentDays: 0,
        recordedDays: 0,
        rate: null,
      }).success,
    ).toBe(true);

    expect(studentListItemLimitedSchema.shape).toHaveProperty('sections');
    expect(studentListItemLimitedSchema.shape).toHaveProperty('attendanceRate');
  });
});
