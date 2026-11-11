import { Font } from '@react-pdf/renderer';
import { FONT_FAMILY_LATIN, registerFonts } from '../fonts';
import { textWidthPt } from '../measure';
import { PRINTABLE_SUBSTITUTES, keepWordsWhole, toPrintable, wrapLongTokens } from '../text';

interface LoadedFont {
  data: { hasGlyphForCodePoint(codePoint: number): boolean };
  load(): Promise<void>;
}

async function latinFont(fontWeight: 400 | 700): Promise<LoadedFont['data']> {
  registerFonts();
  const source = (Font as unknown as { getFont(d: object): LoadedFont }).getFont({
    fontFamily: FONT_FAMILY_LATIN,
    fontWeight,
  });
  await source.load();
  return source.data;
}

describe('PRINTABLE_SUBSTITUTES', () => {
  it.each([400, 700] as const)(
    'maps only characters the bundled Noto Sans (%s) lacks, onto characters it has',
    async (weight) => {
      const font = await latinFont(weight);
      for (const [from, to] of Object.entries(PRINTABLE_SUBSTITUTES)) {
        expect([from, font.hasGlyphForCodePoint(from.codePointAt(0) as number)]).toEqual([from, false]);
        expect([to, font.hasGlyphForCodePoint(to.codePointAt(0) as number)]).toEqual([to, true]);
      }
    },
  );
});

describe('toPrintable', () => {
  it('rewrites the ledger arrow the finance service writes', () => {
    expect(toPrintable('Payment RCP-420-2611-0040 via cash → invoice INV-420-2606-0005')).toBe(
      'Payment RCP-420-2611-0040 via cash › invoice INV-420-2606-0005',
    );
  });

  it('leaves Devanagari, dashes and ordinary punctuation alone', () => {
    const text = 'ट्यूशन शुल्क — कार्तिक २०८३ (कक्षा १२) · 13% – “quoted”';
    expect(toPrintable(text)).toBe(text);
  });
});

describe('keepWordsWhole', () => {
  it('never splits a word into hyphenation syllables', () => {
    expect(keepWordsWhole('computer-lab')).toEqual(['computer-lab']);
    expect(keepWordsWhole('laboratory')).toEqual(['laboratory']);
  });
});

describe('wrapLongTokens', () => {
  const WIDTH = 150;

  it('leaves text whose every token fits untouched', () => {
    const text = 'Payment RCP-420-2611-0040 via cheque › invoice INV-420-2606-0005';
    expect(wrapLongTokens(text, WIDTH, 10)).toBe(text);
  });

  it('breaks an over-long token after its own separators, losing and inventing nothing', () => {
    const token = '3f9a1c2e-77b0-4d1e-9a51-0c2b8e6d4f10/ledger-correction-reversal-entry';
    const wrapped = wrapLongTokens(`Adjustment ref ${token}`, WIDTH, 10);
    const lines = wrapped.split('\n');
    expect(lines.length).toBeGreaterThan(1);
    expect(wrapped.replace(/\n/g, '')).toBe(`Adjustment ref ${token}`);
    for (const line of lines.slice(1)) expect(textWidthPt(line, 10)).toBeLessThanOrEqual(WIDTH);
    for (const line of lines.slice(0, -1)) expect(line).toMatch(/[-/_.:]$/);
  });

  it('cuts a token with no separators at the width', () => {
    const token = 'A'.repeat(60);
    const lines = wrapLongTokens(token, WIDTH, 10).split('\n');
    expect(lines.join('')).toBe(token);
    for (const line of lines) expect(textWidthPt(line, 10)).toBeLessThanOrEqual(WIDTH);
  });

  it('breaks a long Devanagari token only at its own separators', () => {
    const token = 'वार्षिक-परीक्षा-शुल्क/प्रयोगात्मक-परीक्षा-शुल्क';
    const wrapped = wrapLongTokens(token, 60, 10);
    expect(wrapped.replace(/\n/g, '')).toBe(token);
    for (const line of wrapped.split('\n').slice(0, -1)) expect(line).toMatch(/[-/]$/);
  });

  it('never cuts inside a Devanagari word that has no separator', () => {
    const word = 'प्रयोगात्मकपरीक्षाशुल्क';
    expect(wrapLongTokens(word, 20, 10)).toBe(word);
  });
});
