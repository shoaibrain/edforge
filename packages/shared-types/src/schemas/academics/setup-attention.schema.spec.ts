import { sectionAttentionResponseSchema } from './setup-attention.schema';

describe('sectionAttentionResponseSchema readiness (#1892)', () => {
  const base = { schoolId: 's', academicYearId: 'y', checkedDates: [], items: [], unchecked: [] };

  it('accepts a response without readiness (older services)', () => {
    expect(sectionAttentionResponseSchema.parse(base)).toEqual(base);
  });

  it('accepts counts, and null for a count whose read failed', () => {
    const readiness = { studentsWithoutGuardian: 3, teachersWithoutClasses: { count: 1, staff: [{ staffId: 't', name: null }] } };
    expect(sectionAttentionResponseSchema.parse({ ...base, readiness }).readiness).toEqual(readiness);
    expect(sectionAttentionResponseSchema.parse({ ...base, readiness: { studentsWithoutGuardian: null, teachersWithoutClasses: null } }).readiness)
      .toEqual({ studentsWithoutGuardian: null, teachersWithoutClasses: null });
    expect(sectionAttentionResponseSchema.safeParse({ ...base, readiness: { studentsWithoutGuardian: -1, teachersWithoutClasses: null } }).success).toBe(false);
  });
});
