/**
 * Pro-rating, owner rule 2026-11-13 ("only the joining period"):
 * annual = the remaining share of the year; quarterly = only the join
 * quarter, later quarters in full, earlier ones refused; monthly = the join
 * month by days remaining, later months in full, earlier ones refused. Only
 * new admissions and transfers pro-rate; imports and returning students bill
 * in full; a join after the year ends is refused, never billed as 0.
 */

import { bsToGregorian } from '@aibrains/shared-types';
import { billedPeriodOf, planProRate, quartersOf, periodRangeOf, termOfLabel, type ProRateFee, type ProRateJoin } from './pro-rate.service';

const YEAR = { startDate: '2026-01-01', endDate: '2026-12-31' };
const annual: ProRateFee = { feeStructureId: 'annual', amount: 12000, frequency: 'annual', proRateOnMidTermEntry: true };
const quarterly: ProRateFee = { feeStructureId: 'q', amount: 9000, frequency: 'quarterly', proRateOnMidTermEntry: true };
const monthly: ProRateFee = { feeStructureId: 'm', amount: 2800, frequency: 'monthly', proRateOnMidTermEntry: true };
const once: ProRateFee = { feeStructureId: 'once', amount: 5000, frequency: 'one_time', proRateOnMidTermEntry: true };

const joined = (joinDate: string, over: Partial<ProRateJoin> = {}): ProRateJoin => ({ joinDate, enrollmentType: 'new', entrySource: 'admission', ...over });
const label = (l: string) => ({ kind: 'label' as const, label: l });

describe('planProRate', () => {
  it('annual: billed for the remaining share of the year, to the paisa', () => {
    // 2026-07-02 → 183 of 365 days remain.
    const plan = planProRate([annual], YEAR, joined('2026-07-02'), label('First Term'));
    expect(plan.refusals).toEqual([]);
    expect(plan.discounts).toEqual([expect.objectContaining({ feeStructureId: 'annual', amount: 5983.56 })]);
  });

  it('a student who joined on or before the first day bills in full', () => {
    expect(planProRate([annual, quarterly, monthly], YEAR, joined('2026-01-01'), label('Q3'))).toEqual({ discounts: [], refusals: [], notices: [] });
  });

  describe('quarterly (review H2)', () => {
    it('only the join quarter is pro-rated; later quarters bill in full', () => {
      // Q3 of 2026 runs 2026-07-02 to 2026-09-30.
      const join = joined('2026-08-01');
      const q3 = planProRate([quarterly], YEAR, join, label('Third Term'));
      const q4 = planProRate([quarterly], YEAR, join, label('Fourth Term'));
      expect(q3.discounts).toHaveLength(1);
      expect(q3.discounts[0].amount).toBeGreaterThan(0);
      expect(q4).toEqual({ discounts: [], refusals: [], notices: [] });
    });

    it('a quarter that ended before the student joined is refused', () => {
      const plan = planProRate([quarterly], YEAR, joined('2026-07-02'), label('First Term'));
      expect(plan.discounts).toEqual([]);
      expect(plan.refusals).toEqual([expect.objectContaining({ reason: 'BEFORE_JOINING', feeStructureIds: ['q'] })]);
    });

    it('a month label bills the quarter that contains it', () => {
      const plan = planProRate([quarterly], YEAR, joined('2026-08-01'), label('August 2026'));
      expect(plan.discounts[0].feeStructureId).toBe('q');
    });
  });

  describe('monthly (#505)', () => {
    const year = { startDate: '2026-04-14', endDate: '2027-04-13' };

    it('#505: 2,800 a month, joined 20 Aug — August is pro-rated by the 12 days left', () => {
      const plan = planProRate([monthly], year, joined('2026-08-20'), label('August 2026'));
      expect(plan.discounts).toEqual([expect.objectContaining({ amount: 1716.13 })]);
    });

    it('later months bill in full; earlier months are refused', () => {
      const join = joined('2026-08-20');
      expect(planProRate([monthly], year, join, label('September 2026'))).toEqual({ discounts: [], refusals: [], notices: [] });
      expect(planProRate([monthly], year, join, label('July 2026')).refusals[0].reason).toBe('BEFORE_JOINING');
    });

    it('a BS month label is that BS month', () => {
      const shrawan = { start: bsToGregorian(2083, 4, 1), end: bsToGregorian(2083, 4, 31) };
      const plan = planProRate([monthly], year, joined(shrawan.start), label('Shrawan 2083'));
      expect(plan).toEqual({ discounts: [], refusals: [], notices: [] });
      const mid = planProRate([monthly], year, joined(bsToGregorian(2083, 4, 16)), label('Saun'));
      expect(mid.discounts).toHaveLength(1);
    });

    it('a label that names no month or term cannot place a joiner, so it is refused rather than billed in full', () => {
      const plan = planProRate([monthly], year, joined('2026-08-20'), label('Annual'));
      expect(plan.refusals).toEqual([expect.objectContaining({ reason: 'PERIOD_NOT_MAPPED' })]);
    });
  });

  it('one-time fees are always billed in full', () => {
    expect(planProRate([once], YEAR, joined('2026-07-02'), label('First Term'))).toEqual({ discounts: [], refusals: [], notices: [] });
  });

  describe('who pro-rates (review H1)', () => {
    it.each(['new', 'new_admission', 'transfer'])('%s does', (enrollmentType) => {
      expect(planProRate([annual], YEAR, joined('2026-07-02', { enrollmentType }), label('Q3')).discounts).toHaveLength(1);
    });

    it.each(['returning', 're_enrollment', null])('%s does not', (enrollmentType) => {
      expect(planProRate([annual], YEAR, joined('2026-07-02', { enrollmentType }), label('Q3'))).toEqual({ discounts: [], refusals: [], notices: [] });
    });

    it('a row a bulk import created bills in full: its date is the import day', () => {
      expect(
        planProRate([annual, quarterly], YEAR, joined('2026-07-02', { entrySource: 'import' }), label('Q3')),
      ).toEqual({ discounts: [], refusals: [], notices: [] });
    });

    it('no enrollment for the year bills in full', () => {
      expect(planProRate([annual], YEAR, null, label('Q3'))).toEqual({ discounts: [], refusals: [], notices: [] });
    });

    it('a join after the year ends is refused, never billed as 0', () => {
      const plan = planProRate([annual, quarterly], YEAR, joined('2027-01-05'), label('Q3'));
      expect(plan.discounts).toEqual([]);
      expect(plan.refusals).toEqual([
        expect.objectContaining({ reason: 'JOIN_OUTSIDE_YEAR', feeStructureIds: ['annual', 'q'] }),
      ]);
    });
  });

  describe('the enrollment invoice bills the joining period', () => {
    it('quarterly and monthly are priced for the period the join date falls in', () => {
      const plan = planProRate([quarterly, monthly], YEAR, joined('2026-08-20'), { kind: 'joining' });
      expect(plan.refusals).toEqual([]);
      expect(plan.discounts.map((d) => d.feeStructureId)).toEqual(['q', 'm']);
    });

    it('a BS-calendar year prices the join month in BS', () => {
      const year = { startDate: bsToGregorian(2083, 1, 1), endDate: bsToGregorian(2083, 12, 30) };
      const join = bsToGregorian(2083, 4, 16);
      const plan = planProRate([monthly], year, joined(join), { kind: 'joining' });
      expect(plan.discounts[0].reason).toContain(`billed ${bsToGregorian(2083, 4, 1)} to`);
    });
  });

  it('amounts stay whole paisa (review L3)', () => {
    const plan = planProRate([{ ...annual, amount: 2800.55 }], YEAR, joined('2026-07-02'), label('Q3'));
    expect(Number.isInteger(Math.round(plan.discounts[0].amount * 100) * 1)).toBe(true);
    expect(plan.discounts[0].amount.toString()).toMatch(/^\d+(\.\d{1,2})?$/);
  });
});

describe('billedPeriodOf', () => {
  it('terms and quarters name a quarter of the year', () => {
    const quarters = quartersOf(YEAR);
    expect(billedPeriodOf('Second Term', YEAR)).toEqual({ kind: 'quarter', index: 2, range: quarters[1] });
    expect(billedPeriodOf(' q4 ', YEAR)?.range).toEqual(quarters[3]);
  });

  it('AD months, with or without a year, inside the academic year', () => {
    expect(billedPeriodOf('Aug 2026', YEAR)).toEqual({ kind: 'month', range: { start: '2026-08-01', end: '2026-08-31' } });
    expect(billedPeriodOf('February', YEAR)).toEqual({ kind: 'month', range: { start: '2026-02-01', end: '2026-02-28' } });
  });

  it('BS months in Devanagari, with Devanagari digits', () => {
    expect(billedPeriodOf('श्रावण २०८३', YEAR)).toEqual({
      kind: 'month',
      range: { start: bsToGregorian(2083, 4, 1), end: bsToGregorian(2083, 4, 31) },
    });
  });

  it('a numeric year-month is BS from 2070, AD before', () => {
    expect(billedPeriodOf('2083-03', YEAR)).toEqual({
      kind: 'month',
      range: { start: bsToGregorian(2083, 3, 1), end: bsToGregorian(2083, 3, 32) },
    });
    expect(billedPeriodOf('2026/08', YEAR)).toEqual({ kind: 'month', range: { start: '2026-08-01', end: '2026-08-31' } });
    expect(billedPeriodOf('2026-13', YEAR)).toBeUndefined();
  });

  it('free text maps to nothing', () => {
    expect(billedPeriodOf('Lab fee top-up', YEAR)).toBeUndefined();
    expect(billedPeriodOf('', YEAR)).toBeUndefined();
    expect(billedPeriodOf(undefined, YEAR)).toBeUndefined();
  });
});

describe('quartersOf', () => {
  it('splits the year into four contiguous runs covering every day', () => {
    const q = quartersOf(YEAR);
    expect(q[0].start).toBe('2026-01-01');
    expect(q[3].end).toBe('2026-12-31');
    for (let i = 1; i < 4; i++) {
      const prevEnd = new Date(`${q[i - 1].end}T00:00:00Z`).getTime();
      expect(new Date(`${q[i].start}T00:00:00Z`).getTime() - prevEnd).toBe(86_400_000);
    }
  });
  describe('verification N1: only a marked admission or transfer is pro-rated', () => {
    const fee: ProRateFee = { feeStructureId: 'fs-annual', amount: 12000, frequency: 'annual', proRateOnMidTermEntry: true };

    it('a row with no entry source bills in full and says the join date is unverified', () => {
      const plan = planProRate([fee], YEAR, joined('2026-07-02', { entrySource: undefined }), label('Q3'));
      expect(plan.discounts).toEqual([]);
      expect(plan.notices).toEqual([expect.objectContaining({ code: 'JOIN_DATE_UNVERIFIED', feeStructureIds: ['fs-annual'] })]);
    });

    it('an imported row bills in full without a notice', () => {
      expect(planProRate([fee], YEAR, joined('2026-07-02', { entrySource: 'import' }), label('Q3')))
        .toEqual({ discounts: [], refusals: [], notices: [] });
    });

    it('admission and transfer rows pro-rate', () => {
      for (const entrySource of ['admission', 'transfer']) {
        const plan = planProRate([fee], YEAR, joined('2026-07-02', { entrySource }), label('Q3'));
        expect(plan.discounts).toHaveLength(1);
        expect(plan.notices).toEqual([]);
      }
    });
  });
  describe('verification N3: the labels operators actually use', () => {
    // BS 2083 runs from 2026-04-14; the year is the school's BS academic year.
    const BS_YEAR = { startDate: '2026-04-14', endDate: '2027-04-13' };
    const SHRAWAN_2083 = { kind: 'month', range: { start: '2026-07-17', end: '2026-08-16' } };
    const q = (index: number) => ({ kind: 'quarter', index, range: quartersOf(BS_YEAR)[index - 1] });

    it.each([
      ['Shrawan 2083', SHRAWAN_2083],
      ['साउन', SHRAWAN_2083],
      ['Shrawn', SHRAWAN_2083],
      ['Saun', SHRAWAN_2083],
      ['श्रावण २०८३', SHRAWAN_2083],
      ['2083 Shrawan', SHRAWAN_2083],
      ['Shrawan 2083/84', SHRAWAN_2083],
      ['Shrawan (2083)', SHRAWAN_2083],
      ['2083-04', SHRAWAN_2083],
      ['Magh', { kind: 'month', range: expect.objectContaining({ start: expect.stringMatching(/^2027-01/) }) }],
      ['कात्तिक', { kind: 'month', range: expect.objectContaining({ start: expect.stringMatching(/^2026-10/) }) }],
      ['Q1', q(1)],
      ['Q1 2083', q(1)],
      ['Term 1', q(1)],
      ['Term I', q(1)],
      ['Term-3', q(3)],
      ['First Term', q(1)],
      ['First Term 2083', q(1)],
      ['1st Term', q(1)],
      ['First Terminal', q(1)],
      ['Second Quarter', q(2)],
      ['Q3 (Oct-Dec)', q(3)],
    ])('%s', (label, expected) => {
      expect(billedPeriodOf(label, BS_YEAR)).toEqual(expected);
    });

    it.each([
      ['Aug 26', { kind: 'month', range: { start: '2026-08-01', end: '2026-08-31' } }],
      ['Aug 2026', { kind: 'month', range: { start: '2026-08-01', end: '2026-08-31' } }],
      ['August', { kind: 'month', range: { start: '2026-08-01', end: '2026-08-31' } }],
    ])('AD %s', (label, expected) => {
      expect(billedPeriodOf(label, YEAR)).toEqual(expected);
    });

    it.each(['Annual', 'Lab-Shrawan 2083', 'Q5', 'Term V', 'Shrawan Magh', '   '])('%s is not a period', (label) => {
      expect(billedPeriodOf(label, BS_YEAR)).toBeUndefined();
    });
  });

  describe('verification N3: a monthly fee billed under a term label', () => {
    const monthly: ProRateFee = { feeStructureId: 'fs-m', amount: 3000, frequency: 'monthly', proRateOnMidTermEntry: true };

    it('in the term the student joined, only the join month is billed, from the join date', () => {
      // Q3 of 2026 runs Jul 2 to Oct 1; joined 2026-08-17 (15 of August's 31 days remain).
      const plan = planProRate([monthly], YEAR, joined('2026-08-17'), label('Q3'));
      expect(plan.refusals).toEqual([]);
      expect(plan.discounts).toEqual([
        expect.objectContaining({ feeStructureId: 'fs-m', amount: 1548.39, reason: expect.stringContaining('the join month (2026-08-01 to 2026-08-31) only') }),
      ]);
    });

    it('a later term bills in full; an earlier one is before joining', () => {
      expect(planProRate([monthly], YEAR, joined('2026-08-17'), label('Q4')).discounts).toEqual([]);
      expect(planProRate([monthly], YEAR, joined('2026-08-17'), label('Q1')).refusals).toEqual([
        expect.objectContaining({ reason: 'BEFORE_JOINING', feeStructureIds: ['fs-m'] }),
      ]);
    });
  });
});

describe('termly fees on the school\'s own terms (#1515)', () => {
  // A BS 2083 year with three terms, as identity stores them.
  const terms = [
    { name: 'First Terminal', shortName: 'T1', startDate: '2026-04-14', endDate: '2026-08-15' },
    { name: 'Second Terminal', shortName: 'T2', startDate: '2026-08-16', endDate: '2026-12-15' },
    { name: 'Final Terminal', startDate: '2026-12-16', endDate: '2027-04-13' },
  ];
  const year = { startDate: '2026-04-14', endDate: '2027-04-13', terms };
  const termly: ProRateFee = { feeStructureId: 'exam', amount: 3000, frequency: 'term', proRateOnMidTermEntry: true };
  // Joined 2026-09-01: 106 of the Second Terminal's 122 days remain; 3000 × 106 / 122 = 2606.56 billed.
  const secondTermDiscount = [expect.objectContaining({ feeStructureId: 'exam', amount: 393.44, reason: expect.stringContaining('2026-08-16 to 2026-12-15') })];

  it('the join term is pro-rated whichever way the period names it', () => {
    for (const l of ['Second Terminal', 'second terminal', 'T2', 'Second Term', 'Term 2', 'October 2026']) {
      expect({ l, ...planProRate([termly], year, joined('2026-09-01'), label(l)) }).toEqual({ l, discounts: secondTermDiscount, refusals: [], notices: [] });
    }
    expect(planProRate([termly], year, joined('2026-09-01'), { kind: 'joining' }).discounts).toEqual(secondTermDiscount);
  });

  it('later terms bill in full and an earlier term is refused', () => {
    expect(planProRate([termly], year, joined('2026-09-01'), label('Final Terminal'))).toEqual({ discounts: [], refusals: [], notices: [] });
    const before = planProRate([termly], year, joined('2026-09-01'), label('First Terminal'));
    expect(before.refusals).toEqual([expect.objectContaining({ reason: 'BEFORE_JOINING', feeStructureIds: ['exam'] })]);
  });

  it('a period the terms cannot place, or a year with no terms, is refused, never billed in full', () => {
    expect(planProRate([termly], year, joined('2026-09-01'), label('Q4')).refusals).toEqual([expect.objectContaining({ reason: 'PERIOD_NOT_MAPPED' })]);
    const none = planProRate([termly], { startDate: year.startDate, endDate: year.endDate }, joined('2026-09-01'), label('Second Terminal'));
    expect(none.refusals).toEqual([expect.objectContaining({ reason: 'PERIOD_NOT_MAPPED', message: expect.stringContaining('no terms are set') })]);
  });

  it('a student joining between terms pays the next term in full', () => {
    const gap = { ...year, terms: [terms[0], { ...terms[1], startDate: '2026-09-10' }, terms[2]] };
    expect(planProRate([termly], gap, joined('2026-09-01'), { kind: 'joining' }).discounts).toEqual([]);
  });

  it('termOfLabel names nothing for free text', () => {
    expect(termOfLabel('Dashain fee', terms, year)).toBeUndefined();
    expect(termOfLabel(undefined, terms, year)).toBeUndefined();
  });
});

describe('periodRangeOf: the duplicate guard compares periods, not spellings', () => {
  const terms = [
    { name: 'First Terminal', shortName: 'T1', startDate: '2026-04-14', endDate: '2026-08-15' },
    { name: 'Second Terminal', startDate: '2026-08-16', endDate: '2026-12-15' },
    { name: 'Final Terminal', startDate: '2026-12-16', endDate: '2027-04-13' },
  ];
  const year = { startDate: '2026-04-14', endDate: '2027-04-13', terms };
  const firstTerm = '2026-04-14..2026-08-15';

  it('reads every spelling of a school term as that term', () => {
    for (const label of ['First Terminal', 'first  terminal', 'T1', 'Term 1', 'Q1', '1st Term']) {
      expect(periodRangeOf(label, year)).toBe(firstTerm);
    }
    expect(periodRangeOf('Second Term', year)).toBe('2026-08-16..2026-12-15');
  });

  it('reads a month as that month, never the term holding it, so two months stay two periods', () => {
    expect(periodRangeOf('Shrawan 2083', year)).toBe(periodRangeOf('2083-04', year));
    expect(periodRangeOf('Shrawan', year)?.startsWith(bsToGregorian(2083, 4, 1))).toBe(true);
    expect(periodRangeOf('Shrawan', year)).not.toBe(periodRangeOf('Bhadra', year));
    expect(periodRangeOf('Shrawan', year)).not.toBe(firstTerm);
  });

  it('without terms an ordinal is a quarter of the year; an ordinal past the last term or an unknown label is undefined', () => {
    const plain = { startDate: '2026-04-14', endDate: '2027-04-13' };
    const q1 = quartersOf(plain)[0];
    expect(periodRangeOf('First Term', plain)).toBe(`${q1.start}..${q1.end}`);
    expect(periodRangeOf('T1', plain)).toBe(`${q1.start}..${q1.end}`);
    expect(periodRangeOf('Fourth Term', year)).toBeUndefined();
    expect(periodRangeOf('Lab fee round', year)).toBeUndefined();
    expect(periodRangeOf('', year)).toBeUndefined();
  });
});
