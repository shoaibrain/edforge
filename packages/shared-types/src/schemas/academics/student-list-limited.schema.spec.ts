import { STUDENT_SENSITIVE_LIST_FIELDS, studentListItemLimitedSchema, studentListItemSchema } from './student.schema';

describe('studentListItemLimitedSchema (CORE-2.B00, POL-13)', () => {
  it('is the list item without the sensitive fields', () => {
    const full = Object.keys(studentListItemSchema.shape);
    const limited = Object.keys(studentListItemLimitedSchema.shape);
    expect(full.filter((k) => !limited.includes(k)).sort()).toEqual([...STUDENT_SENSITIVE_LIST_FIELDS].sort());
  });
});
