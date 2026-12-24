import { readFileSync } from 'fs';
import { join } from 'path';
import { formatCurrency, formatNPR, type CurrencyFormatOpts } from '../currency';

describe('formatCurrency: sign-style symbols in English have no space', () => {
  it.each([
    [143280, 'USD', {}, '$143,280.00'],
    [143280, 'USD', { decimals: 0 }, '$143,280'],
    [143280, 'GBP', {}, '£143,280.00'],
    [143280, 'EUR', {}, '€143,280.00'],
    [143280, 'CAD', {}, 'CA$143,280.00'],
    [143280, 'AUD', {}, 'A$143,280.00'],
    [0, 'USD', {}, '$0.00'],
    [0, 'USD', { decimals: 0 }, '$0'],
    [-500, 'USD', {}, '-$500.00'],
    [-143280, 'GBP', { decimals: 0 }, '-£143,280'],
    [-0.5, 'EUR', {}, '-€0.50'],
    [-500, 'USD', { showSymbol: false }, '-500.00'],
    [150000, 'USD', { short: true }, '$150,000'],
    [-150000, 'USD', { short: true }, '-$150,000'],
    [150000, 'USD', { compact: true }, '$150.0K'],
  ] as Array<[number, string, CurrencyFormatOpts, string]>)('%p %s %j -> %s', (amount, currency, opts, expected) => {
    expect(formatCurrency(amount, currency, opts)).toBe(expected);
  });

  it('keeps a space after a currency code it has no sign for', () => {
    expect(formatCurrency(1000, 'JPY')).toBe('JPY 1,000.00');
    expect(formatCurrency(-1000, 'JPY')).toBe('JPY -1,000.00');
    expect(formatCurrency(150000, 'JPY', { short: true })).toBe('JPY 150,000');
  });
});

describe('formatCurrency: rupees are exactly as before', () => {
  it.each([
    [0, 'NPR', {}, 'NPR 0.00'],
    [150000, 'NPR', {}, 'NPR 1,50,000.00'],
    [-500, 'NPR', {}, 'NPR -500.00'],
    [1234567, 'INR', {}, 'INR 12,34,567.00'],
    [12500, 'NPR', { locale: 'ne' }, 'रू १२,५००.००'],
    [-500, 'NPR', { locale: 'ne' }, 'रू -५००.००'],
    [150000, 'NPR', { short: true }, 'NPR 1.5 lakh'],
    [490000, 'NPR', { compact: true }, 'NPR 4.9L'],
  ] as Array<[number, string, CurrencyFormatOpts, string]>)('%p %s %j -> %s', (amount, currency, opts, expected) => {
    expect(formatCurrency(amount, currency, opts)).toBe(expected);
  });

  it('formatNPR is unchanged for zero and negatives', () => {
    expect(formatNPR(0)).toBe('NPR 0.00');
    expect(formatNPR(-500)).toBe('NPR -500.00');
  });

  // Every NPR and INR output across amounts (zero, negatives, lakh, crore) and
  // options (no symbol, Nepali digits, compact, short, decimals), captured from
  // the formatter before this change. Printed papers and invoices call this
  // same function, so this pins rupee papers too.
  const golden: Array<[string, number, string, string]> = JSON.parse(
    readFileSync(join(__dirname, 'currency-rupee-golden.json'), 'utf8'),
  );
  it(`matches all ${golden.length} recorded rupee outputs`, () => {
    expect(golden.length).toBeGreaterThan(200);
    const changed = golden.filter(([c, a, o, out]) => formatCurrency(a, c, JSON.parse(o)) !== out);
    expect(changed).toEqual([]);
  });
});
