import { LEGACY_INTEGER_POLICY, LETTER_CASES, NEB_POLICY } from '@aibrains/shared-types';
import { deriveLetterForPercentage } from './term-aggregation';

const scales = { NEB: NEB_POLICY, LEGACY: LEGACY_INTEGER_POLICY };

describe('result letters follow the shared policy fixtures (ACAD-1.B12)', () => {
  it.each(LETTER_CASES.filter(c => c.letter !== null))('$policy $percent ($rounding) → $letter', ({ policy, percent, rounding, letter }) => {
    const scale = scales[policy];
    expect(deriveLetterForPercentage(percent, scale.letterGrades as never, rounding ?? scale.roundingRule).letter).toBe(letter);
  });

  it('no longer drops a mark between two-decimal bands to the lowest letter (179.99 of 200)', () => {
    expect(deriveLetterForPercentage((179.99 / 200) * 100, NEB_POLICY.letterGrades as never).letter).toBe('A+');
  });

  it('gives a mark below every floor the lowest band', () => {
    expect(deriveLetterForPercentage(-5, NEB_POLICY.letterGrades as never).letter).toBe('E');
  });
});
