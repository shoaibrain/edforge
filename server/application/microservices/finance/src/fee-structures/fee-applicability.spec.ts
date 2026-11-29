import {
  feeAppliesToEnrollmentType,
  feeAppliesToGrade,
  feeNotApplicableReason,
  partitionFeesByGrade,
  partitionFeesForStudent,
  toFeeEnrollmentType,
} from './fee-applicability';

const fee = (id: string, gradeLevels: string[]) => ({ id, gradeLevels });

describe('fee-applicability (#477)', () => {
  describe('feeAppliesToGrade', () => {
    it('applies a grade-scoped fee to a listed grade', () => {
      expect(feeAppliesToGrade(fee('a', ['2']), '2')).toBe(true);
    });

    it('does not apply a grade-scoped fee to an unlisted grade', () => {
      expect(feeAppliesToGrade(fee('a', ['2']), '9')).toBe(false);
    });

    it('applies an unscoped fee to every grade', () => {
      expect(feeAppliesToGrade(fee('a', []), '9')).toBe(true);
    });

    it('applies when the grade is unknown, rather than dropping the fee', () => {
      expect(feeAppliesToGrade(fee('a', ['2']), undefined)).toBe(true);
      expect(feeAppliesToGrade(fee('a', ['2']), '')).toBe(true);
    });

    it('matches grade codes exactly — no prefix or numeric coercion', () => {
      expect(feeAppliesToGrade(fee('a', ['1']), '10')).toBe(false);
      expect(feeAppliesToGrade(fee('a', ['10']), '1')).toBe(false);
    });

    it('honours non-numeric local grade codes', () => {
      expect(feeAppliesToGrade(fee('a', ['ECD', 'PPC']), 'PPC')).toBe(true);
      expect(feeAppliesToGrade(fee('a', ['ECD', 'PPC']), 'NUR')).toBe(false);
    });
  });

  describe('partitionFeesByGrade', () => {
    // The exact shape that produced #477: grade-2 and grade-3 tuition
    // selected for a cohort containing grade 5 and grade 9 students.
    const g2 = fee('g2', ['2']);
    const g3 = fee('g3', ['3']);
    const all = fee('uniform', []);

    it('keeps only the fees the grade allows', () => {
      const { applicable, excluded, gradeResolved } = partitionFeesByGrade([g2, g3], '2');
      expect(applicable).toEqual([g2]);
      expect(excluded).toEqual([g3]);
      expect(gradeResolved).toBe(true);
    });

    it('excludes every fee when the grade matches none', () => {
      const { applicable, excluded } = partitionFeesByGrade([g2, g3], '9');
      expect(applicable).toEqual([]);
      expect(excluded).toEqual([g2, g3]);
    });

    it('keeps unscoped fees alongside grade-scoped ones', () => {
      const { applicable } = partitionFeesByGrade([g2, g3, all], '9');
      expect(applicable).toEqual([all]);
    });

    it('preserves input order in the applicable set', () => {
      const { applicable } = partitionFeesByGrade([all, g2, g3], '2');
      expect(applicable.map(f => f.id)).toEqual(['uniform', 'g2']);
    });

    it('reports gradeResolved:false and keeps everything when grade is unknown', () => {
      const { applicable, excluded, gradeResolved } = partitionFeesByGrade([g2, g3], undefined);
      expect(applicable).toEqual([g2, g3]);
      expect(excluded).toEqual([]);
      expect(gradeResolved).toBe(false);
    });

    it('does not mutate the input array', () => {
      const input = [g2, g3];
      partitionFeesByGrade(input, '2');
      expect(input).toEqual([g2, g3]);
    });

    it('handles an empty fee list', () => {
      const { applicable, excluded } = partitionFeesByGrade([], '2');
      expect(applicable).toEqual([]);
      expect(excluded).toEqual([]);
    });
  });
});

describe('fee-applicability — enrollment type', () => {
  const fee = (id: string, gradeLevels: string[], enrollmentTypes?: string[]) => ({ id, gradeLevels, enrollmentTypes });

  it('maps academics\' `new` to the fees\' `new_admission`; unknown values are unknown', () => {
    expect(toFeeEnrollmentType('new')).toBe('new_admission');
    expect(toFeeEnrollmentType('new_admission')).toBe('new_admission');
    expect(toFeeEnrollmentType('returning')).toBe('returning');
    expect(toFeeEnrollmentType('transfer')).toBe('transfer');
    expect(toFeeEnrollmentType('re_enrollment')).toBe('re_enrollment');
    expect(toFeeEnrollmentType('alumni')).toBeNull();
    expect(toFeeEnrollmentType(undefined)).toBeNull();
  });

  it('a fee limited to new admissions does not apply to a returning student', () => {
    expect(feeAppliesToEnrollmentType(fee('a', [], ['new_admission']), 'returning')).toBe(false);
    expect(feeAppliesToEnrollmentType(fee('a', [], ['new_admission']), 'new_admission')).toBe(true);
  });

  it('an empty list means every type, and an unknown type applies (as an unknown grade does)', () => {
    expect(feeAppliesToEnrollmentType(fee('a', [], []), 'returning')).toBe(true);
    expect(feeAppliesToEnrollmentType(fee('a', [], undefined), 'returning')).toBe(true);
    expect(feeAppliesToEnrollmentType(fee('a', [], ['new_admission']), null)).toBe(true);
  });

  it('reports grade before enrollment type', () => {
    const both = fee('a', ['1'], ['new_admission']);
    expect(feeNotApplicableReason(both, { gradeLevel: '5', enrollmentType: 'returning' })).toBe('grade');
    expect(feeNotApplicableReason(both, { gradeLevel: '1', enrollmentType: 'returning' })).toBe('enrollment_type');
    expect(feeNotApplicableReason(both, { gradeLevel: '1', enrollmentType: 'new_admission' })).toBeNull();
  });

  it('partitions with the reason and keeps input order', () => {
    const tuition = fee('tuition', []);
    const admission = fee('admission', [], ['new_admission']);
    const g2 = fee('g2', ['2']);
    const result = partitionFeesForStudent([tuition, admission, g2], { gradeLevel: '3', enrollmentType: 'returning' });
    expect(result.applicable.map(f => f.id)).toEqual(['tuition']);
    expect(result.excluded.map(e => [e.fee.id, e.reason])).toEqual([
      ['admission', 'enrollment_type'],
      ['g2', 'grade'],
    ]);
  });
});

describe('opt-in fees (#1589)', () => {
  const grade = { feeStructureId: 'g', gradeLevels: [], assignmentMode: 'grade' as const };
  const legacy = { feeStructureId: 'l', gradeLevels: [] };
  const optIn = { feeStructureId: 'o', gradeLevels: [], assignmentMode: 'opt_in' as const };
  const optInG5 = { feeStructureId: 'o5', gradeLevels: ['5'], assignmentMode: 'opt_in' as const };

  it('a grade fee, or one stored before assignmentMode existed, ignores assignments', () => {
    expect(feeNotApplicableReason(grade, {})).toBeNull();
    expect(feeNotApplicableReason(legacy, { assignedFeeIds: new Set() })).toBeNull();
  });

  it('an opt-in fee applies only when the student is assigned it', () => {
    expect(feeNotApplicableReason(optIn, { assignedFeeIds: new Set(['o']) })).toBeNull();
    expect(feeNotApplicableReason(optIn, { assignedFeeIds: new Set(['other']) })).toBe('not_assigned');
  });

  it('unknown assignments bill no opt-in fee, unlike an unknown grade', () => {
    expect(feeNotApplicableReason(optIn, {})).toBe('not_assigned');
  });

  it('an opt-in fee limited to grades still checks the grade first', () => {
    expect(feeNotApplicableReason(optInG5, { gradeLevel: '2', assignedFeeIds: new Set(['o5']) })).toBe('grade');
    expect(feeNotApplicableReason(optInG5, { gradeLevel: '5', assignedFeeIds: new Set(['o5']) })).toBeNull();
  });

  it('partitionFeesForStudent splits grade and opt-in fees for one student', () => {
    const { applicable, excluded } = partitionFeesForStudent([grade, optIn, legacy], { assignedFeeIds: new Set() });
    expect(applicable.map((f) => f.feeStructureId)).toEqual(['g', 'l']);
    expect(excluded).toEqual([{ fee: optIn, reason: 'not_assigned' }]);
  });
});
