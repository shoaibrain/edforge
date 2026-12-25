import { paidThroughOf } from './finance-definitions';

const bill = (month: string, amountDue = 0, status = amountDue > 0 ? 'issued' : 'paid') => ({
  status,
  amountDue,
  billingPeriodRange: `2027-${month}-01..2027-${month}-28`,
});

describe('paidThroughOf', () => {
  it('stops before the earliest period still owing', () => {
    expect(paidThroughOf([bill('01'), bill('02'), bill('03', 100), bill('04')])).toBe('2027-02-28');
  });

  it('counts a period paid ahead when nothing is owing', () => {
    expect(paidThroughOf([bill('02'), bill('01')])).toBe('2027-02-28');
  });

  it('says nothing while a period is only partly paid', () => {
    expect(paidThroughOf([bill('01', 1, 'partially_paid'), { ...bill('01'), status: 'paid' }])).toBeUndefined();
  });

  it('says nothing while previous dues are owed', () => {
    expect(paidThroughOf([bill('01')], 500)).toBeUndefined();
  });

  it('says nothing when a bill still owing names no dates', () => {
    expect(paidThroughOf([bill('01'), { status: 'issued', amountDue: 50 }])).toBeUndefined();
  });

  it('ignores drafts, cancelled and written-off bills', () => {
    expect(paidThroughOf([bill('01'), bill('02', 100, 'draft'), bill('03', 0, 'cancelled'), bill('04', 0, 'written_off')]))
      .toBe('2027-01-28');
  });
});
