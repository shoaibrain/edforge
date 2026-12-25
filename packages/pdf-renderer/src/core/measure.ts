/**
 * Width arithmetic for laying out tables before react-pdf lays them out.
 *
 * Column widths are decided once per table, up front, so a column is the same
 * width on every row and every page. That needs a text width without a layout
 * pass, so the advance widths of the bundled Noto Sans are tabulated here for
 * the characters amounts, dates, identifiers and English fee names are made
 * of. Anything else is measured at the widest glyph in the font, which errs
 * wide — the safe direction when deciding where an over-long token must break.
 */

import type { PageSize, Orientation } from '../primitives/Page';

/**
 * Advance widths of Noto Sans Regular in em, for printable ASCII and the
 * punctuation ledger text uses. `measure.spec.ts` checks every entry against
 * the bundled font file.
 */
// prettier-ignore
const NOTO_SANS_ADVANCE_EM: Record<string, number> = {
  ' ': 0.26, '!': 0.269, '"': 0.408, '#': 0.646, '$': 0.572, '%': 0.831, '&': 0.732, "'": 0.225,
  '(': 0.3, ')': 0.3, '*': 0.551, '+': 0.572, ',': 0.268, '-': 0.322, '.': 0.268, '/': 0.372,
  '0': 0.572, '1': 0.572, '2': 0.572, '3': 0.572, '4': 0.572, '5': 0.572, '6': 0.572, '7': 0.572,
  '8': 0.572, '9': 0.572, ':': 0.268, ';': 0.268, '<': 0.572, '=': 0.572, '>': 0.572, '?': 0.434,
  '@': 0.899, 'A': 0.639, 'B': 0.65, 'C': 0.632, 'D': 0.73, 'E': 0.556, 'F': 0.519, 'G': 0.728,
  'H': 0.741, 'I': 0.339, 'J': 0.273, 'K': 0.619, 'L': 0.524, 'M': 0.907, 'N': 0.76, 'O': 0.781,
  'P': 0.605, 'Q': 0.781, 'R': 0.622, 'S': 0.549, 'T': 0.556, 'U': 0.731, 'V': 0.6, 'W': 0.93,
  'X': 0.586, 'Y': 0.566, 'Z': 0.572, '[': 0.329, '\\': 0.372, ']': 0.329, '^': 0.572, '_': 0.444,
  '`': 0.281, 'a': 0.561, 'b': 0.615, 'c': 0.48, 'd': 0.615, 'e': 0.564, 'f': 0.344, 'g': 0.615,
  'h': 0.618, 'i': 0.258, 'j': 0.258, 'k': 0.534, 'l': 0.258, 'm': 0.935, 'n': 0.618, 'o': 0.605,
  'p': 0.615, 'q': 0.615, 'r': 0.413, 's': 0.479, 't': 0.361, 'u': 0.618, 'v': 0.508, 'w': 0.786,
  'x': 0.529, 'y': 0.51, 'z': 0.47, '{': 0.38, '|': 0.551, '}': 0.38, '~': 0.572, '–': 0.5,
  '—': 1, '−': 0.572, '‹': 0.31, '›': 0.31, '·': 0.268, '•': 0.376, '…': 0.791, '‘': 0.175,
  '’': 0.175, '“': 0.359, '”': 0.359,
};

/**
 * Used for any character not in the table. No glyph in the bundled Latin
 * subset is wider than 1 em (the em dash), so this never under-measures Latin
 * text; `measure.spec.ts` checks that against the font too.
 */
const FALLBACK_EM = 1;

/**
 * Width of `text` in points at `fontSize`, set in Noto Sans Regular. Exact for
 * the characters in the table (kerning aside) and an over-estimate for the rest.
 */
export function textWidthPt(text: string, fontSize: number): number {
  let em = 0;
  for (const ch of text) em += NOTO_SANS_ADVANCE_EM[ch] ?? FALLBACK_EM;
  return em * fontSize;
}

const PT_PER_MM = 72 / 25.4;

/** Portrait page dimensions in points. */
const PAGE_SIZE_PT: Record<PageSize, { width: number; height: number }> = {
  A4: { width: 595.28, height: 841.89 },
  A5: { width: 419.53, height: 595.28 },
  LETTER: { width: 612, height: 792 },
};

/** Width between the left and right margins, in points. */
export function contentWidthPt(
  size: PageSize,
  orientation: Orientation,
  margins: { left: number; right: number },
): number {
  const page = PAGE_SIZE_PT[size];
  const pageWidth = orientation === 'landscape' ? page.height : page.width;
  return pageWidth - (margins.left + margins.right) * PT_PER_MM;
}

/** Height between the top and bottom margins, in points. */
export function contentHeightPt(
  size: PageSize,
  orientation: Orientation,
  margins: { top: number; bottom: number },
): number {
  const page = PAGE_SIZE_PT[size];
  const pageHeight = orientation === 'landscape' ? page.width : page.height;
  return pageHeight - (margins.top + margins.bottom) * PT_PER_MM;
}

/** What follows the words at the foot of a paper: signature lines and the check code. */
const SIGNED_FOOT_PT = 230;
/** Room a page's footer takes from the content height. */
const FOOTER_PT = 40;

/**
 * Whether a paper's closing words, signatures and check code fit on one page.
 * A block held together when it cannot fit is drawn over itself and off the
 * paper, so it has to be left to flow. Errs towards flowing.
 */
export function closingFitsOnePage(
  template: {
    pageSize: PageSize;
    orientation: Orientation;
    margins: { top: number; right: number; bottom: number; left: number };
  },
  words: string[],
  fontSize: number,
  lineHeight: number,
): boolean {
  const { pageSize, orientation, margins } = template;
  const width = contentWidthPt(pageSize, orientation, margins);
  const lines = words
    .flatMap((w) => w.split('\n'))
    .reduce((n, w) => n + Math.max(1, Math.ceil(textWidthPt(w, fontSize) / width)), 0);
  const height = lines * fontSize * lineHeight + words.length * 12 + SIGNED_FOOT_PT;
  return height <= contentHeightPt(pageSize, orientation, margins) - FOOTER_PT;
}
