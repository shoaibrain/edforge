/**
 * The line at the top of every page after the first, so a loose sheet can be
 * traced: who issued it, which document, and which page of how many. It sits
 * in the top margin and takes no room from the content.
 */

import * as React from 'react';
import { Text, StyleSheet } from '@react-pdf/renderer';
import { DEFAULT_COLORS, DEFAULT_FONT_SIZE } from '../core/theme';
import { t, type Lang } from '../core/i18n';
import { pickFontFamily } from '../core/fonts';
import { toPrintable } from '../core/text';

export interface ContinuationLineProps {
  school: string;
  /** The document and whose it is. Blank parts are left out. */
  parts: Array<string | undefined>;
  /** The page's margins in millimetres. */
  margins: { top: number; right: number; left: number };
  lang: Lang;
}

const PT_PER_MM = 72 / 25.4;

/** A school name can be very long; past this it would take a third line. */
const MAX_SCHOOL_CHARS = 80;

const styles = StyleSheet.create({
  line: { position: 'absolute', textAlign: 'right', fontSize: DEFAULT_FONT_SIZE.xs, color: DEFAULT_COLORS.textMuted },
});

export const ContinuationLine: React.FC<ContinuationLineProps> = ({ school, parts, margins, lang }) => {
  const name = school.length > MAX_SCHOOL_CHARS ? `${school.slice(0, MAX_SCHOOL_CHARS - 1)}…` : school;
  const top = toPrintable(name);
  const text = toPrintable(parts.filter(Boolean).join(' · '));
  return (
    <Text
      fixed
      style={[
        styles.line,
        {
          top: Math.max(4, margins.top * PT_PER_MM - 30),
          left: `${margins.left}mm`,
          right: `${margins.right}mm`,
          fontFamily: pickFontFamily(`${top}${text}${t('common', 'pageOf', lang, { page: 1, total: 1 })}`),
        },
      ]}
      render={({ pageNumber, totalPages }) =>
        pageNumber > 1 ? `${top}\n${text} · ${t('common', 'pageOf', lang, { page: pageNumber, total: totalPages })}` : ''
      }
    />
  );
};
