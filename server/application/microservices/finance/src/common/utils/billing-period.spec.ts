import { billingPeriodKeyOf, normaliseBillingPeriod } from './billing-period';

describe('normaliseBillingPeriod', () => {
  it.each([
    ['Computer Lab - Shrawan 2082', 'computer lab - shrawan 2082'],
    ['Computer Lab - Shrawan 2082 ', 'computer lab - shrawan 2082'],
    ['  computer   lab -\tShrawan 2082', 'computer lab - shrawan 2082'],
    ['Shrawan २०८२', 'shrawan 2082'],
    ['2083-03', '2083-03'],
  ])('%j → %j', (input, expected) => {
    expect(normaliseBillingPeriod(input)).toBe(expected);
  });
});

describe('billingPeriodKeyOf', () => {
  it('prefers the stored key, falls back to the normalised label, and is undefined with neither', () => {
    expect(billingPeriodKeyOf({ billingPeriod: 'X ', billingPeriodKey: 'stored' })).toBe('stored');
    expect(billingPeriodKeyOf({ billingPeriod: 'Baisakh 2083 ' })).toBe('baisakh 2083');
    expect(billingPeriodKeyOf({})).toBeUndefined();
  });
});
