/**
 * Text preparation for table cells.
 *
 * Three react-pdf behaviours shape these helpers:
 *
 *  - A character missing from the font prints as a stray mark. The bundled
 *    Noto Sans is the fontsource *latin* subset, which has no arrows, so
 *    ledger text such as "via cash → invoice INV-…" printed "via cash ’invoice".
 *  - With no hyphenation callback, textkit splits English words with its
 *    hyphenation dictionary ("com-puter", "lab-oratory").
 *  - Whenever textkit breaks inside a word it inserts a hyphen, even right after
 *    a hyphen already in the word ("INV--420"). So an over-long token cannot be
 *    given break points through the hyphenation callback; it is pre-wrapped
 *    with real newlines at its own separators instead.
 */

import { textWidthPt } from './measure';

/**
 * Substitutes for characters the bundled fonts cannot draw. Each target is
 * covered by both Noto Sans weights; `text.spec.ts` checks every entry against
 * the font files.
 */
export const PRINTABLE_SUBSTITUTES: Readonly<Record<string, string>> = {
  '→': '›',
  '⟶': '›',
  '➔': '›',
  '⇒': '›',
  '⇨': '›',
  '←': '‹',
  '⟵': '‹',
  '⇐': '‹',
  '⇄': '–',
  '↔': '–',
  '⇔': '–',
  '●': '•',
  '▪': '•',
};

export function toPrintable(text: string): string {
  let out = '';
  for (const ch of text) out += PRINTABLE_SUBSTITUTES[ch] ?? ch;
  return out;
}

/** Hyphenation callback that never splits a word. */
export const keepWordsWhole = (word: string): string[] => [word];

const SEPARATOR_BOUNDARY = /(?<=[-/_.:])/;
const DEVANAGARI = /[ऀ-ॿ]/;

/**
 * Break any whitespace-delimited token wider than `maxWidthPt` onto several
 * lines, cutting after its own separators (- / _ . :) so no character is lost
 * and none is invented. A Latin token with no usable separator is cut at the
 * width. A Devanagari token is only cut at separators: cutting between code
 * points could split a conjunct or detach a vowel sign, which changes what the
 * word says. Tokens that fit are returned unchanged.
 */
export function wrapLongTokens(text: string, maxWidthPt: number, fontSize: number): string {
  return text
    .split(/( +)/)
    .map((token) => {
      if (textWidthPt(token, fontSize) <= maxWidthPt) return token;
      const devanagari = DEVANAGARI.test(token);
      const pieces = token
        .split(SEPARATOR_BOUNDARY)
        .flatMap((p) => (devanagari ? [p] : cutToWidth(p, maxWidthPt, fontSize)));
      const lines: string[] = [];
      let line = '';
      for (const piece of pieces) {
        if (line && textWidthPt(line + piece, fontSize) > maxWidthPt) {
          lines.push(line);
          line = piece;
        } else {
          line += piece;
        }
      }
      return [...lines, line].join('\n');
    })
    .join('');
}

function cutToWidth(piece: string, maxWidthPt: number, fontSize: number): string[] {
  const parts: string[] = [];
  let current = '';
  for (const ch of piece) {
    if (current && textWidthPt(current + ch, fontSize) > maxWidthPt) {
      parts.push(current);
      current = ch;
    } else {
      current += ch;
    }
  }
  return current ? [...parts, current] : parts;
}
