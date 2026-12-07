import { sectionsSummaryResponseSchema, sectionSummaryItemSchema } from './sections-summary.schema';

const item = {
  sectionId: 'sec-1',
  studentCount: 3,
  attendance: { recordedCount: 2, byStatus: { present: 2 }, state: 'in_progress' as const },
  gradebook: { gradedStudentCount: 2, finalizedCount: 0, passingCount: 2, averagePercentage: 71.5 },
};

describe('sectionsSummaryResponseSchema', () => {
  it('accepts the original shape without the gradebook fill counts, names or school-day flag', () => {
    expect(sectionsSummaryResponseSchema.safeParse({ schoolId: 's', date: '2026-12-07', termId: null, items: [{ ...item, gradebook: null }] }).success).toBe(true);
  });

  it('accepts the gradebook fill counts, names and school-day flag', () => {
    const parsed = sectionsSummaryResponseSchema.parse({
      schoolId: 's',
      date: '2026-12-07',
      termId: 'term-1',
      isSchoolDay: true,
      items: [{
        ...item,
        sectionName: 'Class 5 A', sectionNumber: '001', courseId: 'c-1', courseName: 'Mathematics', courseCode: 'MATH-5',
        primaryTeacherId: 'st-1', primaryTeacherName: 'Teacher One',
        gradebook: { ...item.gradebook, assessmentCount: 2, totalCells: 6, enteredCells: 5, blankCount: 1, zeroOnEverythingCount: 0, ready: false },
      }],
    });
    expect(parsed.items[0].gradebook).toMatchObject({ totalCells: 6, blankCount: 1, ready: false });
    expect(parsed.items[0].courseName).toBe('Mathematics');
  });

  it('accepts a null school-day flag and rejects a non-boolean one', () => {
    const base = { schoolId: 's', date: '2026-12-07', termId: null, items: [] };
    expect(sectionsSummaryResponseSchema.safeParse({ ...base, isSchoolDay: null }).success).toBe(true);
    expect(sectionsSummaryResponseSchema.safeParse({ ...base, isSchoolDay: 'yes' }).success).toBe(false);
  });

  it('rejects negative or fractional fill counts', () => {
    expect(sectionSummaryItemSchema.safeParse({ ...item, gradebook: { ...item.gradebook, blankCount: -1 } }).success).toBe(false);
    expect(sectionSummaryItemSchema.safeParse({ ...item, gradebook: { ...item.gradebook, totalCells: 1.5 } }).success).toBe(false);
  });
});
