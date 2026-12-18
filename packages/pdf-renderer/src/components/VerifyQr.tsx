/**
 * VerifyQr — the QR code that lets anyone check a printed document is
 * genuine (#1858 B4): it opens the public verify page for the document's
 * signed token. Drawn as vector squares, so it prints sharp at any size.
 */

import * as React from 'react';
import { View, Text, Svg, Path, StyleSheet } from '@react-pdf/renderer';
import QRCode from 'qrcode';
import { DEFAULT_COLORS, DEFAULT_FONT_SIZE } from '../core/theme';
import { pickFontFamily } from '../core/fonts';
import { t, type Lang } from '../core/i18n';

export interface VerifyQrProps {
  url: string;
  /** Printed size of the code in points. */
  size?: number;
  lang?: Lang;
}

const styles = StyleSheet.create({
  box: { alignItems: 'center', width: 90 },
  caption: { fontSize: DEFAULT_FONT_SIZE.xs, color: DEFAULT_COLORS.textMuted, textAlign: 'center', marginTop: 2 },
});

/** The dark modules of the code as one SVG path, one unit per module, plus the side length. */
export function qrPath(text: string): { d: string; modules: number } {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size;
  const parts: string[] = [];
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (qr.modules.get(x, y)) parts.push(`M${x} ${y}h1v1h-1z`);
    }
  }
  return { d: parts.join(''), modules: n };
}

export const VerifyQr: React.FC<VerifyQrProps> = ({ url, size = 64, lang = 'en' }) => {
  const { d, modules } = qrPath(url);
  const caption = t('common', 'scanToVerify', lang);
  return (
    <View style={styles.box} wrap={false}>
      <Svg width={size} height={size} viewBox={`-2 -2 ${modules + 4} ${modules + 4}`}>
        <Path d={d} fill={DEFAULT_COLORS.text} />
      </Svg>
      <Text style={[styles.caption, { fontFamily: pickFontFamily(caption) }]}>{caption}</Text>
    </View>
  );
};
