import { billingPeriodKeyOf, normaliseBillingPeriod, billsPeriod, claimPeriodKeyOf } from './billing-period';

describe('normaliseBillingPeriod', () => {
  it.each([
    ['Computer Lab - Shrawan 2082', 'computer lab-shrawan 2082'],
    ['Computer Lab - Shrawan 2082 ', 'computer lab-shrawan 2082'],
    ['  computer   lab -\tShrawan 2082', 'computer lab-shrawan 2082'],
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

  it('review nits: zero-width spaces, dashes and their spacing, full-width digits (probe P8)', () => {
    const base = normaliseBillingPeriod('Computer Lab - Shrawan 2082');
    for (const variant of [
      'Computer Lab - Shrawan 2082 ',
      'computer lab - shrawan 2082',
      'Computer Lab - Shrawan २०८२',
      'Computer Lab - Shrawan\u00a02082',
      'Computer Lab - Shrawan\u200b 2082',
      'Computer Lab \u2013 Shrawan 2082',
      'Computer Lab-Shrawan 2082',
      'Computer Lab - Shrawan \uff12\uff10\uff18\uff12',
    ]) {
      expect(normaliseBillingPeriod(variant)).toBe(base);
    }
  });

  it('a label of only spaces or invisible characters is empty', () => {
    expect(normaliseBillingPeriod('   ')).toBe('');
    expect(normaliseBillingPeriod('\u200b \u00a0')).toBe('');
  });
});


describe('billsPeriod / claimPeriodKeyOf (#1515 follow-up)', () => {
  const rangeOf = (label: string | undefined) => (label === 'T1' || label === 'First Terminal' ? '2026-04-14..2026-08-15' : undefined);

  it('matches the same label, or periods that share a day', () => {
    expect(billsPeriod({ billingPeriod: 'T1' }, { key: 't1' })).toBe(true);
    expect(billsPeriod({ billingPeriod: 'First Terminal' }, { key: 't1', range: '2026-04-14..2026-08-15' }, rangeOf)).toBe(true);
    expect(billsPeriod({ billingPeriod: 'x', billingPeriodRange: '2026-08-15..2026-09-14' }, { key: 't1', range: '2026-04-14..2026-08-15' })).toBe(true);
    expect(billsPeriod({ billingPeriod: 'x', billingPeriodRange: '2026-08-16..2026-09-14' }, { key: 't1', range: '2026-04-14..2026-08-15' })).toBe(false);
    expect(billsPeriod({ billingPeriod: 'First Terminal' }, { key: 't1' }, rangeOf)).toBe(false);
  });

  it('claims on the days when the invoice has them, else on the label', () => {
    expect(claimPeriodKeyOf({ billingPeriodKey: 't1', billingPeriodRange: '2026-04-14..2026-08-15' })).toBe('@2026-04-14..2026-08-15');
    expect(claimPeriodKeyOf({ billingPeriodKey: 't1' })).toBe('t1');
    expect(claimPeriodKeyOf({})).toBeUndefined();
  });
});
