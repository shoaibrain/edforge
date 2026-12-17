/**
 * Core utilities for @aibrains/pdf-renderer documents.
 *
 * Sprint C.0.2 — exports theme tokens, i18n helper, and format helpers.
 * Subsequent sprints (C.0.3+) add fonts registration, layout primitives,
 * and reusable components on top of these.
 */

export {
  DEFAULT_COLORS,
  DEFAULT_SPACING,
  DEFAULT_FONT_SIZE,
  DEFAULT_MARGINS_MM,
} from './theme';
export type { Colors, Spacing, FontSize, Margins } from './theme';

export { t, tDual } from './i18n';
export type { Lang, Namespace } from './i18n';

export { formatDate, formatNumber, formatCurrency } from './format';
export type { DateFormat, NumberGrouping } from './format';

export { contentWidthPt, contentHeightPt } from './measure';

export {
  registerFonts,
  pickFontFamily,
  FONT_FAMILY_LATIN,
  FONT_FAMILY_DEVANAGARI,
  FONT_FAMILY_SERIF_LATIN,
  FONT_FAMILY_SERIF_DEVANAGARI,
  MIXED_SCRIPT_FONT_STACK,
} from './fonts';
export type { ImageSource, PdfFontFamily, Typeface } from './fonts';

export {
  toPdfBranding,
  schoolPaperFields,
  letterheadOf,
  footerTextOf,
  pickSignatories,
  principalSignatureOf,
  scriptOf,
} from './school-paper';
export type { SchoolBrandingSource } from './school-paper';
