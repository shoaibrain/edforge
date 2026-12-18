/**
 * SignatureBlock — the school's signatures across the foot of a document,
 * with the seal beside them: one column per signatory (signature image,
 * line, name, caption). The caption is the signatory's own title, else the
 * role's wording, in English, Nepali or both.
 */

import * as React from 'react';
import { View, Text, Image, StyleSheet } from '@react-pdf/renderer';
import { DEFAULT_COLORS, DEFAULT_FONT_SIZE, DEFAULT_SPACING } from '../core/theme';
import { pickFontFamily, type ImageSource, type Typeface } from '../core/fonts';
import { t } from '../core/i18n';
import type { PdfSignatory } from '../descriptors/types';

export interface SignatureBlockProps {
  signatories: readonly PdfSignatory[];
  sealSrc?: ImageSource;
  /** `en`, `ne` or `both`: which wording to print under each line. */
  script?: 'en' | 'ne' | 'both';
  typeface?: Typeface;
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'flex-end',
    marginTop: DEFAULT_SPACING.xl,
  },
  seal: { width: 64, height: 64, objectFit: 'contain', marginRight: 'auto' },
  column: { width: 150, marginLeft: DEFAULT_SPACING.md, alignItems: 'center' },
  signature: { height: 32, objectFit: 'contain', marginBottom: 2 },
  line: { borderTopWidth: 0.75, borderColor: DEFAULT_COLORS.text, width: '100%', marginTop: 32, marginBottom: 2 },
  lineUnderImage: { marginTop: 0 },
  name: { fontSize: DEFAULT_FONT_SIZE.sm, color: DEFAULT_COLORS.text, textAlign: 'center' },
  caption: { fontSize: DEFAULT_FONT_SIZE.xs, color: DEFAULT_COLORS.textMuted, textAlign: 'center' },
});

export function captionsOf(s: PdfSignatory, script: 'en' | 'ne' | 'both'): string[] {
  const en = s.title ?? t('common', `role_${s.role}`, 'en');
  const ne = s.titleNe ?? t('common', `role_${s.role}`, 'ne');
  if (script === 'en') return [en];
  if (script === 'ne') return [ne];
  return en === ne ? [en] : [en, ne];
}

export function namesOf(s: PdfSignatory, script: 'en' | 'ne' | 'both'): string[] {
  const names = script === 'en' ? [s.name ?? s.nameNe] : script === 'ne' ? [s.nameNe ?? s.name] : [s.name, s.nameNe];
  return names.filter((n): n is string => !!n);
}

export const SignatureBlock: React.FC<SignatureBlockProps> = ({ signatories, sealSrc, script = 'en', typeface }) => {
  if (signatories.length === 0 && !sealSrc) return null;
  const font = (text: string) => ({ fontFamily: pickFontFamily(text, typeface) });
  return (
    <View style={styles.row} wrap={false}>
      {sealSrc && <Image style={styles.seal} src={sealSrc} />}
      {signatories.map((s) => (
        <View key={s.id} style={styles.column}>
          {s.signatureSrc && <Image style={styles.signature} src={s.signatureSrc} />}
          <View style={s.signatureSrc ? [styles.line, styles.lineUnderImage] : styles.line} />
          {namesOf(s, script).map((n) => (
            <Text key={`n-${n}`} style={[styles.name, font(n)]}>{n}</Text>
          ))}
          {captionsOf(s, script).map((c) => (
            <Text key={`c-${c}`} style={[styles.caption, font(c)]}>{c}</Text>
          ))}
        </View>
      ))}
    </View>
  );
};
