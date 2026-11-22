import { randomUUID } from 'crypto';
import { SECTION_ROLL_NUMBERS_MAX_ITEMS, sectionRollNumbersSchema } from './index';

const items = (n: number) => Array.from({ length: n }, (_, i) => ({ studentId: randomUUID(), rollNumber: String(i + 1) }));

describe('sectionRollNumbersSchema (ACAD-5.B09, ACAD-REVIEW-90)', () => {
  it('keeps the token, every roll and the audit row inside one 100-item transaction', () => {
    expect(1 + SECTION_ROLL_NUMBERS_MAX_ITEMS + 1).toBe(100);
  });

  it('accepts 98 rolls and refuses 99', () => {
    expect(sectionRollNumbersSchema.safeParse({ items: items(98) }).success).toBe(true);
    expect(sectionRollNumbersSchema.safeParse({ items: items(99) }).success).toBe(false);
  });
});
