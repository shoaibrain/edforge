/**
 * BrandedHeader — page header with logo, school name, and address.
 *
 * Used by Invoice, Receipt, Report Card, Admit Card. Per template config:
 *   - `header.showLogo` — toggle the logo (if branding.logoS3Key present)
 *   - `header.showSchoolName` — toggle the school name
 *   - `header.showSchoolAddress` — toggle the address lines
 *   - `header.tagline` — optional tagline below the school name
 *
 * Logo source: callers must pre-resolve the S3 key to a URL or Buffer and
 * pass it as the `logoSrc` prop. The header doesn't fetch anything.
 */

import * as React from 'react';
import { View, Text, Image, StyleSheet } from '@react-pdf/renderer';
import { DEFAULT_COLORS, DEFAULT_FONT_SIZE, DEFAULT_SPACING } from '../core/theme';
import { pickFontFamily, type ImageSource, type Typeface } from '../core/fonts';
import type { PdfLetterheadLine } from '../descriptors/types';

export interface BrandedHeaderBranding {
  /**
   * Pre-resolved logo source. Accepts URL string, Buffer, or react-pdf
   * SourceObject literal — see `ImageSource` in `core/fonts.ts`. Pass
   * `undefined` to skip.
   */
  logoSrc?: ImageSource;
  schoolName?: string;
  addressLines?: string[];
  phone?: string;
  email?: string;
  /** Printed under the English name when the document shows Nepali. */
  schoolNameNe?: string;
  addressLinesNe?: string[];
  headerLines?: PdfLetterheadLine[];
  typeface?: Typeface;
}

export interface BrandedHeaderConfig {
  showLogo?: boolean;
  showSchoolName?: boolean;
  showSchoolAddress?: boolean;
  showContact?: boolean;
  tagline?: string;
  /** Primary brand color — applied to the school name. Defaults to theme primary. */
  primaryColor?: string;
  /**
   * Which of the school's lines to print: `en` the English ones, `ne` the
   * Devanagari ones, `both` English with Nepali under it. Defaults to `en`,
   * which is the header as it was before the Nepali letterhead existed.
   */
  script?: 'en' | 'ne' | 'both';
}

export interface BrandedHeaderTitle {
  names: string[];
  number?: string;
}

export interface BrandedHeaderProps {
  branding: BrandedHeaderBranding;
  config?: BrandedHeaderConfig;
  /** The paper's name and number. With it, the school sits on the left and these on the right. */
  title?: BrandedHeaderTitle;
  /** The school's tax numbers, under its address. */
  taxLine?: string;
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    paddingBottom: DEFAULT_SPACING.md,
    borderBottomWidth: 1,
    borderBottomColor: DEFAULT_COLORS.border,
    marginBottom: DEFAULT_SPACING.lg,
  },
  titleBlock: {
    alignItems: 'flex-end',
    maxWidth: '40%',
    paddingLeft: DEFAULT_SPACING.sm,
  },
  titlePrimary: {
    fontSize: DEFAULT_FONT_SIZE.xl,
    fontWeight: 'bold',
  },
  titleSecondary: {
    fontSize: DEFAULT_FONT_SIZE.sm,
    color: DEFAULT_COLORS.textMuted,
  },
  titleNumber: {
    fontSize: DEFAULT_FONT_SIZE.sm,
    marginTop: 2,
  },
  logo: {
    width: 64,
    height: 64,
    objectFit: 'contain',
  },
  textBlock: {
    flexDirection: 'column',
    alignItems: 'flex-end',
    flex: 1,
  },
  schoolName: {
    fontSize: DEFAULT_FONT_SIZE.lg,
    fontWeight: 'bold',
    marginBottom: 2,
  },
  tagline: {
    // No italic variant registered in V1 — keep style upright.
    fontSize: DEFAULT_FONT_SIZE.xs,
    color: DEFAULT_COLORS.textMuted,
    marginBottom: 4,
  },
  addressBlock: {
    alignItems: 'flex-end',
  },
  address: {
    fontSize: DEFAULT_FONT_SIZE.xs,
    color: DEFAULT_COLORS.textMuted,
    lineHeight: 1.3,
  },
});

/**
 * The header's text lines for a script choice: the names (English, then
 * Nepali), the extra letterhead lines and the address lines. Exported so a
 * paginating document can measure the header it will print.
 */
export function headerTextLines(
  branding: BrandedHeaderBranding,
  script: 'en' | 'ne' | 'both' = 'en',
): { names: string[]; address: string[]; extraLines: string[] } {
  const showEn = script !== 'ne';
  const showNe = script !== 'en';
  const names = [
    showEn ? branding.schoolName : undefined,
    showNe ? branding.schoolNameNe ?? (showEn ? undefined : branding.schoolName) : undefined,
  ].filter((n): n is string => !!n);
  const address = [
    ...(showEn ? branding.addressLines ?? [] : []),
    ...(showNe ? branding.addressLinesNe ?? (showEn ? [] : branding.addressLines ?? []) : []),
  ];
  const extraLines = (branding.headerLines ?? [])
    .map((line) => [showEn ? line.text : undefined, showNe ? line.textNe ?? (showEn ? undefined : line.text) : undefined]
      .filter((t): t is string => !!t)
      .join(' · '))
    .filter((t) => t.length > 0);
  return { names, address, extraLines };
}

export const BrandedHeader: React.FC<BrandedHeaderProps> = ({
  branding,
  config = {},
  title,
  taxLine,
}) => {
  const {
    showLogo = true,
    showSchoolName = true,
    showSchoolAddress = true,
    showContact = true,
    tagline,
    primaryColor,
    script = 'en',
  } = config;

  const hasLogo = showLogo && branding.logoSrc;
  const schoolColor = primaryColor ?? DEFAULT_COLORS.primary;
  const face = branding.typeface;
  const font = (text: string | undefined) => pickFontFamily(text, face);
  const { names, address, extraLines } = headerTextLines(branding, script);

  return (
    <View style={title ? [styles.container, { borderBottomWidth: 2, borderBottomColor: schoolColor, paddingBottom: DEFAULT_SPACING.sm, marginBottom: DEFAULT_SPACING.sm }] : styles.container}>
      {hasLogo && <Image style={styles.logo} src={branding.logoSrc} />}
      <View style={title ? [styles.textBlock, { alignItems: 'flex-start', paddingLeft: hasLogo ? DEFAULT_SPACING.sm : 0 }] : styles.textBlock}>
        {showSchoolName && names.map((name, idx) => (
          <Text key={`name-${idx}`} style={[styles.schoolName, { color: schoolColor, fontFamily: font(name) }]}>
            {name}
          </Text>
        ))}
        {tagline && (
          <Text style={[styles.tagline, { fontFamily: font(tagline) }]}>{tagline}</Text>
        )}
        {extraLines.map((line, idx) => (
          <Text key={`line-${idx}`} style={[styles.address, { fontFamily: font(line) }]}>{line}</Text>
        ))}
        {showSchoolAddress && address.length > 0 && (
          <View style={styles.addressBlock}>
            {address.map((line, idx) => (
              <Text key={idx} style={[styles.address, { fontFamily: font(line) }]}>{line}</Text>
            ))}
          </View>
        )}
        {showContact && (branding.phone || branding.email) && (
          <Text style={[styles.address, { fontFamily: font('') }]}>
            {[branding.phone, branding.email].filter(Boolean).join(' · ')}
          </Text>
        )}
        {!!taxLine && <Text style={[styles.address, { fontFamily: font(taxLine) }]}>{taxLine}</Text>}
      </View>
      {title && (
        <View style={styles.titleBlock}>
          {title.names.map((name, i) => (
            <Text key={name} style={[i === 0 ? styles.titlePrimary : styles.titleSecondary, { fontFamily: font(name) }]}>{name}</Text>
          ))}
          {title.number && <Text style={[styles.titleNumber, { fontFamily: font(title.number) }]}>{title.number}</Text>}
        </View>
      )}
    </View>
  );
};
