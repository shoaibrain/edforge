/**
 * Width arithmetic for laying out tables before react-pdf lays them out.
 *
 * Column widths are decided once per table, up front, so a column is the same
 * width on every row and every page. That needs a text width without a layout
 * pass. Noto Sans has tabular digits (every digit is 0.572 em), so numeric
 * cells — amounts, quantities, percentages, ISO dates — can be measured
 * exactly from a small advance table. Other characters fall back to a
 * deliberately generous estimate; it is only used to decide where an
 * over-long token must break, where erring wide is the safe direction.
 */

import type { PageSize, Orientation } from '../primitives/Page';

/** Advance widths of Noto Sans Regular, in em, for characters numeric cells contain. */
const NOTO_SANS_ADVANCE_EM: Record<string, number> = {
  '0': 0.572,
  '1': 0.572,
  '2': 0.572,
  '3': 0.572,
  '4': 0.572,
  '5': 0.572,
  '6': 0.572,
  '7': 0.572,
  '8': 0.572,
  '9': 0.572,
  ',': 0.268,
  '.': 0.268,
  '-': 0.322,
  '−': 0.572,
  '–': 0.5,
  '%': 0.831,
  '(': 0.3,
  ')': 0.3,
  '/': 0.372,
  ' ': 0.26,
};

const UPPERCASE_EM = 0.7;
const OTHER_EM = 0.6;

/** Estimated rendered width of `text` in points at `fontSize`, in Noto Sans Regular. */
export function textWidthPt(text: string, fontSize: number): number {
  let em = 0;
  for (const ch of text) {
    em += NOTO_SANS_ADVANCE_EM[ch] ?? (ch !== ch.toLowerCase() ? UPPERCASE_EM : OTHER_EM);
  }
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
