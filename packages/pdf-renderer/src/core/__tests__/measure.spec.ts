import { contentWidthPt, textWidthPt } from '../measure';

describe('textWidthPt', () => {
  it('measures digits exactly — Noto Sans digits are tabular at 0.572 em', () => {
    expect(textWidthPt('0000000000', 10)).toBeCloseTo(57.2, 5);
    expect(textWidthPt('1111111111', 10)).toBeCloseTo(textWidthPt('8888888888', 10), 5);
  });

  it('measures grouped money with separators', () => {
    // 7 digits + comma + period
    expect(textWidthPt('20,000.00', 10)).toBeCloseTo(7 * 5.72 + 2.68 + 2.68, 5);
  });

  it('scales linearly with font size', () => {
    expect(textWidthPt('1,25,000.00', 20)).toBeCloseTo(2 * textWidthPt('1,25,000.00', 10), 5);
  });

  it('estimates other characters generously rather than narrowly', () => {
    expect(textWidthPt('INVOICE', 10)).toBeGreaterThanOrEqual(7 * 6);
  });
});

describe('contentWidthPt', () => {
  it('is A4 portrait minus 15 mm each side', () => {
    expect(contentWidthPt('A4', 'portrait', { left: 15, right: 15 })).toBeCloseTo(510.24, 1);
  });

  it('uses the long edge in landscape', () => {
    expect(contentWidthPt('A4', 'landscape', { left: 15, right: 15 })).toBeCloseTo(756.85, 1);
  });

  it('handles A5 and LETTER', () => {
    expect(contentWidthPt('A5', 'portrait', { left: 12, right: 12 })).toBeCloseTo(351.5, 1);
    expect(contentWidthPt('LETTER', 'portrait', { left: 0, right: 0 })).toBe(612);
  });
});
