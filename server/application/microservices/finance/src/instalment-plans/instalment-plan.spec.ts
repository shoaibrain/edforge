import { evenSplit, planStatus, validatePlan } from './instalment-plan';

const three = [
  { dueDate: '2027-01-10', amount: 3000 },
  { dueDate: '2027-02-10', amount: 3000 },
  { dueDate: '2027-03-10', amount: 3000 },
];

describe('validatePlan', () => {
  it('accepts a plan within the balance and window', () => {
    expect(validatePlan(three, 9000, '2027-01-01')).toBeUndefined();
  });
  it('refuses when nothing is owed, or the plan is bigger than the balance', () => {
    expect(validatePlan(three, 0, '2027-01-01')).toBe('NOTHING_OWED');
    expect(validatePlan(three, 8999.99, '2027-01-01')).toBe('TOTAL_EXCEEDS_BALANCE');
  });
  it('refuses a single instalment, zero amounts, unordered dates and dates outside today..180 days', () => {
    expect(validatePlan([three[0]], 9000, '2027-01-01')).toBe('COUNT_OUT_OF_RANGE');
    expect(validatePlan(Array(13).fill(0).map((_, k) => ({ dueDate: `2027-01-${String(k + 10).padStart(2, '0')}`, amount: 1 })), 9000, '2027-01-01')).toBe('COUNT_OUT_OF_RANGE');
    expect(validatePlan([{ dueDate: '2027-01-10', amount: 0 }, three[1]], 9000, '2027-01-01')).toBe('AMOUNT_NOT_POSITIVE');
    expect(validatePlan([three[1], three[0]], 9000, '2027-01-01')).toBe('DATES_NOT_ASCENDING');
    expect(validatePlan([{ dueDate: '2027-01-10', amount: 1 }, { dueDate: '2027-01-10', amount: 1 }], 9000, '2027-01-01')).toBe('DATES_NOT_ASCENDING');
    expect(validatePlan(three, 9000, '2027-01-11')).toBe('DATE_OUT_OF_RANGE');
    expect(validatePlan([three[0], { dueDate: '2084-01-10', amount: 3000 }], 9000, '2027-01-01')).toBe('DATE_OUT_OF_RANGE');
  });
});

describe('validatePlan, bad input never throws', () => {
  it('returns a reason for non-finite or fractional-paisa amounts and malformed dates', () => {
    expect(validatePlan([{ dueDate: '2027-01-10', amount: NaN }, three[1]], 9000, '2027-01-01')).toBe('AMOUNT_NOT_POSITIVE');
    expect(validatePlan([{ dueDate: '2027-01-10', amount: Infinity }, three[1]], 9000, '2027-01-01')).toBe('AMOUNT_NOT_POSITIVE');
    expect(validatePlan(three, NaN, '2027-01-01')).toBe('NOTHING_OWED');
    expect(validatePlan([{ dueDate: '2027-01-10', amount: 33.333 }, three[1]], 9000, '2027-01-01')).toBe('AMOUNT_NOT_WHOLE_PAISA');
    expect(validatePlan([{ dueDate: '2027-01-10T05:00Z', amount: 1 }, three[1]], 9000, '2027-01-01')).toBe('DATE_INVALID');
    expect(validatePlan([three[0], { dueDate: 'soon', amount: 1 }, three[2]], 9000, '2027-01-01')).toBe('DATE_INVALID');
    expect(validatePlan(three, 9000, '2027-01-01T00:00')).toBe('DATE_INVALID');
    expect(validatePlan([three[0], { dueDate: '2027-02-30', amount: 1 }, { dueDate: '2027-03-10', amount: 1 }], 9000, '2027-01-01')).toBe('DATE_INVALID');
    expect(validatePlan([three[0], { dueDate: '2027-13-01', amount: 1 }, { dueDate: '2027-03-10', amount: 1 }], 9000, '2027-01-01')).toBe('DATE_INVALID');
    expect(validatePlan([three[0], { dueDate: '2027-02-32', amount: 1 }, { dueDate: '2027-03-10', amount: 1 }], 9000, '2027-01-01')).toBe('DATE_INVALID');
    expect(validatePlan(three, 9000, '2027-13-01')).toBe('DATE_INVALID');
  });
});

describe('evenSplit', () => {
  it('returns nothing for a bad count or a total under one rupee a part', () => {
    expect(evenSplit(100, 0, '2027-01-10', 30)).toEqual([]);
    expect(evenSplit(100, 1, '2027-01-10', 30)).toEqual([]);
    expect(evenSplit(100, 13, '2027-01-10', 30)).toEqual([]);
    expect(evenSplit(0.02, 3, '2027-01-10', 30)).toEqual([]);
    expect(evenSplit(2.99, 3, '2027-01-10', 30)).toEqual([]);
    expect(evenSplit(NaN, 3, '2027-01-10', 30)).toEqual([]);
  });
  it('splits in whole rupees, sums exactly, and the last part takes the remainder', () => {
    const parts = evenSplit(100, 3, '2027-01-10', 30);
    expect(parts.map((p) => p.amount)).toEqual([33, 33, 34]);
    expect(evenSplit(12500.5, 3, '2027-01-10', 30).map((p) => p.amount)).toEqual([4166, 4166, 4168.5]);
    expect(evenSplit(3, 3, '2027-01-10', 30).map((p) => p.amount)).toEqual([1, 1, 1]);
    expect(parts.map((p) => p.dueDate)).toEqual(['2027-01-10', '2027-02-09', '2027-03-11']);
  });
});

describe('planStatus', () => {
  it('is active with upcoming instalments before the first date', () => {
    const s = planStatus(three, 1000, 1000, '2027-01-05');
    expect(s.state).toBe('active');
    expect(s.instalments.map((i) => i.state)).toEqual(['upcoming', 'upcoming', 'upcoming']);
    expect(s.remaining).toBe(9000);
  });
  it('is due on the day, and late only after the grace days', () => {
    expect(planStatus(three, 0, 0, '2027-01-10').instalments[0].state).toBe('due');
    expect(planStatus(three, 0, 0, '2027-01-13').instalments[0].state).toBe('due');
    const late = planStatus(three, 0, 0, '2027-01-14');
    expect(late.instalments[0].state).toBe('late');
    expect(late.state).toBe('broken');
  });
  it('counts only payments made since the plan', () => {
    const s = planStatus(three, 5000, 8000, '2027-01-12');
    expect(s.paidSincePlan).toBe(3000);
    expect(s.instalments[0].state).toBe('kept');
  });
  it('an early large payment covers later instalments; a catch-up clears late', () => {
    expect(planStatus(three, 0, 6000, '2027-01-05').instalments.map((i) => i.state)).toEqual(['kept', 'kept', 'upcoming']);
    expect(planStatus(three, 0, 3000, '2027-01-20').state).toBe('active');
    expect(planStatus(three, 0, 0, '2027-01-20').state).toBe('broken');
  });
  it('says what each unmet instalment still needs, as a running total', () => {
    const s = planStatus(three, 0, 4000, '2027-02-12');
    expect(s.instalments.map((i) => i.owed)).toEqual([0, 2000, 5000]);
  });
  it('is completed when the last target is met', () => {
    expect(planStatus(three, 0, 9000, '2027-03-11').state).toBe('completed');
  });
  it('compares in whole paisa, with no float drift', () => {
    const p = [{ dueDate: '2027-01-10', amount: 0.1 }, { dueDate: '2027-02-10', amount: 0.2 }];
    expect(planStatus(p, 0, 0.3, '2027-02-10').state).toBe('completed');
  });
});
