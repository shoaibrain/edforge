import * as React from 'react';
import { View, Text, Svg, Path, StyleSheet } from '@react-pdf/renderer';
import JsBarcode from 'jsbarcode';
import { qrPath } from './VerifyQr';
import { pickFontFamily } from '../core/fonts';
import { t, type Lang } from '../core/i18n';
import { DEFAULT_COLORS, DEFAULT_FONT_SIZE, DEFAULT_SPACING } from '../core/theme';

/** What lets a reader check a printed paper. Nothing is printed without it. */
export interface PaperCheck {
  /** The signed address the square code opens. */
  url: string;
  /** The short code a person can type instead. */
  code?: string;
  /** Set on a reprint. */
  copyNumber?: number;
}

/** Room the check area takes above the page's bottom margin, in millimetres. */
export const CHECK_FOOTER_MARGIN_MM = 24;
/** Big enough that a phone camera reads it: about 0.35 mm a square for a signed check address. */
export const CHECK_CODE_PT = 60;

const styles = StyleSheet.create({
  subject: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: DEFAULT_SPACING.sm },
  person: { flexGrow: 1, flexBasis: 0, paddingRight: DEFAULT_SPACING.md },
  facts: { flexGrow: 1, flexBasis: 0 },
  small: { fontSize: DEFAULT_FONT_SIZE.xs, color: DEFAULT_COLORS.textMuted },
  name: { fontSize: DEFAULT_FONT_SIZE.lg, fontWeight: 700 },
  line: { fontSize: DEFAULT_FONT_SIZE.sm },
  box: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-end',
    borderWidth: 1.5,
    borderColor: DEFAULT_COLORS.text,
    borderRadius: 4,
    paddingHorizontal: DEFAULT_SPACING.md,
    paddingVertical: DEFAULT_SPACING.xs,
    marginBottom: DEFAULT_SPACING.sm,
  },
  boxMain: { flexGrow: 1, flexBasis: 0, paddingRight: DEFAULT_SPACING.sm },
  boxSide: { alignItems: 'flex-end' },
  boxStacked: { flexDirection: 'column', alignItems: 'stretch' },
  mainStacked: { flexBasis: 'auto', paddingRight: 0 },
  sideStacked: { alignItems: 'flex-start' },
  figure: { fontSize: DEFAULT_FONT_SIZE.xl, fontWeight: 700 },
  figureStacked: { fontSize: DEFAULT_FONT_SIZE.md, fontWeight: 700 },
  sideValue: { fontSize: DEFAULT_FONT_SIZE.lg, fontWeight: 700 },
  status: {
    fontSize: DEFAULT_FONT_SIZE.sm,
    fontWeight: 700,
    borderWidth: 1,
    borderColor: DEFAULT_COLORS.text,
    borderRadius: 2,
    paddingHorizontal: 6,
    paddingVertical: 1,
    marginBottom: 3,
  },
  check: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 31,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-end',
    marginHorizontal: 24,
    paddingTop: 2,
    borderTopWidth: 1,
    borderTopColor: DEFAULT_COLORS.borderStrong,
  },
  checkLeft: { flexDirection: 'row', alignItems: 'center' },
  checkText: { marginLeft: DEFAULT_SPACING.sm },
  checkTitle: { fontSize: DEFAULT_FONT_SIZE.sm, fontWeight: 700 },
  bars: { alignItems: 'flex-end' },
});

const Line: React.FC<{ text: string; style?: React.ComponentProps<typeof Text>['style'] }> = ({ text, style }) => (
  <Text style={[style ?? styles.line, { fontFamily: pickFontFamily(text) }] as never}>{text}</Text>
);

/** Who the paper is for, beside its dates and references. */
export const PaperSubject: React.FC<{
  label: string;
  name: string;
  details: (string | undefined)[];
  stacked?: boolean;
  children: React.ReactNode;
}> = ({ label, name, details, stacked, children }) => (
  <View style={stacked ? undefined : styles.subject}>
    <View style={stacked ? undefined : styles.person}>
      <Line text={label} style={styles.small} />
      <Line text={name} style={styles.name} />
      {details.filter((d): d is string => !!d).map((d) => <Line key={d} text={d} />)}
    </View>
    <View style={stacked ? undefined : styles.facts}>{children as React.ReactElement}</View>
  </View>
);

export interface FigureBoxProps {
  label: string[];
  figure: string;
  words?: string;
  status?: string;
  sideLabel?: string[];
  side?: string;
  /** Too narrow for the figure and its date side by side. */
  stacked?: boolean;
}

/** The one figure the paper is about, and what state it is in. */
export const FigureBox: React.FC<FigureBoxProps> = ({ label, figure, words, status, sideLabel, side, stacked }) => (
  <View style={stacked ? [styles.box, styles.boxStacked] : styles.box} wrap={false}>
    <View style={stacked ? styles.mainStacked : styles.boxMain}>
      <Line text={label.join(' · ')} style={styles.small} />
      <Line text={figure} style={stacked ? styles.figureStacked : styles.figure} />
      {words && <Line text={words} style={styles.small} />}
    </View>
    <View style={stacked ? styles.sideStacked : styles.boxSide}>
      {status && <Line text={status} style={styles.status} />}
      {side && sideLabel && <Line text={sideLabel.join(' · ')} style={styles.small} />}
      {side && <Line text={side} style={styles.sideValue} />}
    </View>
  </View>
);

/** The paper's number as a Code 128 line barcode, for a counter scanner. */
export function barcodeBits(text: string): string {
  const target: { encodings?: { data: string }[] } = {};
  JsBarcode(target, text, { format: 'CODE128' });
  return (target.encodings ?? []).map((e) => e.data).join('');
}

const Barcode: React.FC<{ value: string }> = ({ value }) => {
  const bits = barcodeBits(value);
  const d = [...bits.matchAll(/1+/g)].map((m) => `M${m.index} 0h${m[0].length}v1h-${m[0].length}z`).join('');
  return (
    <Svg width={Math.min(bits.length * 0.9, 170)} height={26} viewBox={`0 0 ${bits.length} 1`} preserveAspectRatio="none">
      <Path d={d} fill="#000000" />
    </Svg>
  );
};

/** Square code and typed code on the left, line barcode on the right, on every page. */
export const CheckFooter: React.FC<{ check: PaperCheck; number?: string; langs: readonly Lang[] }> = ({
  check,
  number,
  langs,
}) => {
  const qr = qrPath(check.url);
  const host = /^https?:\/\/([^/]+)/.exec(check.url)?.[1] ?? '';
  return (
    <View style={styles.check} fixed>
      <View style={styles.checkLeft}>
        <Svg width={CHECK_CODE_PT} height={CHECK_CODE_PT} viewBox={`-4 -4 ${qr.modules + 8} ${qr.modules + 8}`}>
          <Path d={qr.d} fill="#000000" />
        </Svg>
        <View style={styles.checkText}>
          {langs.slice(0, 2).map((lang, i) => (
            <Line key={lang} text={t('common', 'checkScan', lang)} style={i === 0 ? styles.checkTitle : styles.small} />
          ))}
          {check.code && (
            <Line text={t('common', 'checkType', langs[0], { code: check.code, address: `${host}/check` })} style={styles.small} />
          )}
          {check.copyNumber !== undefined && (
            <Line text={t('common', 'copyOfOriginal', langs[0], { number: String(check.copyNumber) })} style={styles.checkTitle} />
          )}
        </View>
      </View>
      {number && (
        <View style={styles.bars}>
          <Barcode value={number} />
          <Line text={number} style={styles.small} />
        </View>
      )}
    </View>
  );
};
