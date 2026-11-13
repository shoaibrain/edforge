/**
 * Pilot Onboarding Hardening — Sprint PD.0.1
 *
 * Pins the contract that `'opening_balance'` is a valid `LedgerEntryType`.
 * Unknown values still reject (closed enum).
 */

import { ledgerEntryTypeEnum, moneyAmount } from './common';

describe('ledgerEntryTypeEnum — Sprint PD.0.1 opening_balance addition', () => {
  it('accepts the new opening_balance value', () => {
    expect(ledgerEntryTypeEnum.parse('opening_balance')).toBe('opening_balance');
  });

  it('continues to accept the pre-PD values (back-compat)', () => {
    expect(ledgerEntryTypeEnum.parse('invoice')).toBe('invoice');
    expect(ledgerEntryTypeEnum.parse('payment')).toBe('payment');
    expect(ledgerEntryTypeEnum.parse('refund')).toBe('refund');
    expect(ledgerEntryTypeEnum.parse('adjustment')).toBe('adjustment');
    expect(ledgerEntryTypeEnum.parse('write_off')).toBe('write_off');
  });

  it('rejects unknown values (closed enum invariant)', () => {
    expect(() => ledgerEntryTypeEnum.parse('foo')).toThrow();
    expect(() => ledgerEntryTypeEnum.parse('opening_credit')).toThrow();
    expect(() => ledgerEntryTypeEnum.parse('')).toThrow();
  });
});

describe('moneyAmount — FIN-3.13 review: the stored value is paisa-exact', () => {
  it('float noise that passes the two-decimal check is stored as the paisa value', () => {
    const parsed = moneyAmount().parse(0.1 + 0.2);
    expect(parsed).toBe(0.3);
  });

  it('an exact two-decimal amount is unchanged', () => {
    expect(moneyAmount().parse(1250.5)).toBe(1250.5);
    expect(moneyAmount({ allowZero: true }).parse(0)).toBe(0);
  });

  it('a sub-paisa amount is still refused, not rounded in', () => {
    expect(moneyAmount().safeParse(10.005).success).toBe(false);
  });
});
