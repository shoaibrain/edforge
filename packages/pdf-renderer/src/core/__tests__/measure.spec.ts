import { Font } from '@react-pdf/renderer';
import { FONT_FAMILY_LATIN, registerFonts } from '../fonts';
import { contentHeightPt, contentWidthPt, textWidthPt } from '../measure';
import { BOLD_WIDTH_FACTOR } from '../../components/ledger-layout';

interface FontData {
  unitsPerEm: number;
  characterSet: number[];
  glyphForCodePoint(codePoint: number): { advanceWidth: number };
}

async function latinFont(fontWeight: 400 | 700): Promise<FontData> {
  registerFonts();
  const source = (Font as unknown as { getFont(d: object): { load(): Promise<void>; data: FontData } }).getFont({
    fontFamily: FONT_FAMILY_LATIN,
    fontWeight,
  });
  await source.load();
  return source.data;
}

const advanceEm = (font: FontData, ch: string) =>
  font.glyphForCodePoint(ch.codePointAt(0) as number).advanceWidth / font.unitsPerEm;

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
});

describe('textWidthPt against the bundled font', () => {
  it('matches Noto Sans Regular for every printable ASCII character', async () => {
    const font = await latinFont(400);
    for (let cp = 0x20; cp <= 0x7e; cp += 1) {
      const ch = String.fromCodePoint(cp);
      expect([ch, textWidthPt(ch, 1)]).toEqual([ch, expect.closeTo(advanceEm(font, ch), 3)]);
    }
  });

  it('never measures any glyph in the font narrower than it renders', async () => {
    const font = await latinFont(400);
    for (const cp of font.characterSet) {
      const ch = String.fromCodePoint(cp);
      expect(textWidthPt(ch, 1) + 0.0005).toBeGreaterThanOrEqual(advanceEm(font, ch));
    }
  });

  it('keeps bold letters within the header width factor', async () => {
    const regular = await latinFont(400);
    const bold = await latinFont(700);
    for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789%().,-') {
      expect(advanceEm(bold, ch)).toBeLessThanOrEqual(advanceEm(regular, ch) * BOLD_WIDTH_FACTOR);
    }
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

describe('contentHeightPt', () => {
  it('is A4 portrait minus 15 mm top and bottom', () => {
    expect(contentHeightPt('A4', 'portrait', { top: 15, bottom: 15 })).toBeCloseTo(756.85, 1);
  });

  it('uses the short edge in landscape', () => {
    expect(contentHeightPt('A5', 'landscape', { top: 55, bottom: 35 })).toBeCloseTo(164.4, 1);
  });
});
