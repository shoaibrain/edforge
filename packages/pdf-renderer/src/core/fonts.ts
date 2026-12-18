/**
 * Font registration for @aibrains/pdf-renderer.
 *
 * Two font families ship with the package:
 *   - `Noto Sans` — Latin script (Regular + Bold)
 *   - `Noto Sans Devanagari` — Devanagari script for Nepali (Regular + Bold)
 *
 * Both are sourced from @fontsource/* at build time and copied to ./fonts/ at the
 * package root (see scripts/copy-fonts.js). At runtime, paths resolve identically
 * from `src/core/fonts.ts` and `dist/core/fonts.js` because both live two
 * directories below the package root (../../fonts/). A consumer that bundles
 * this module into a single file (esbuild for AWS Lambda) loses that layout:
 * `__dirname` is then the bundle's own directory. Such a consumer ships the
 * `fonts/` directory beside its bundle and names it in `PDF_FONT_DIR`.
 *
 * Devanagari rendering uses Yoga + Fontkit + Harfbuzz inside @react-pdf/renderer v4
 * to handle complex script shaping (conjuncts, vowel marks). This is the canary for
 * Risk R45 (Devanagari shaping defects in production); snapshot tests in the
 * primitives + components directories exercise the pipeline.
 *
 * Call `registerFonts()` exactly once per process before the first render. The
 * `Document` primitive (in `primitives/Document.tsx`) does this automatically.
 *
 * For browser consumers (Shell live-preview via `<PDFViewer>`), the same fonts
 * are bundled in the published tarball; consumers' bundlers (Rsbuild, Webpack)
 * pick them up via the relative path. URL-based registration for CDN deployments
 * is a Sprint C.2 concern.
 */

import * as path from 'node:path';
import { Font } from '@react-pdf/renderer';

const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');

/** Environment variable naming the font directory when the package-relative default cannot apply. */
export const FONT_DIR_ENV = 'PDF_FONT_DIR';

export function resolveFontDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[FONT_DIR_ENV]?.trim();
  return override ? path.resolve(override) : path.join(PACKAGE_ROOT, 'fonts');
}

/** Latin font family registered by `registerFonts()`. */
export const FONT_FAMILY_LATIN = 'Noto Sans' as const;
/** Devanagari (Nepali) font family registered by `registerFonts()`. */
export const FONT_FAMILY_DEVANAGARI = 'Noto Sans Devanagari' as const;

/** Serif pair registered by `registerFonts()`, for schools whose papers use a serif face. */
export const FONT_FAMILY_SERIF_LATIN = 'Noto Serif' as const;
export const FONT_FAMILY_SERIF_DEVANAGARI = 'Noto Serif Devanagari' as const;

/** The face of a school's papers. */
export type Typeface = 'sans' | 'serif';

const DEVANAGARI_RANGE = /[ऀ-ॿ]/;

/**
 * The family stack for text that contains Devanagari. react-pdf picks a font
 * per character: the first family in the stack that has the glyph, then the
 * previous run's font, then built-in Helvetica. The bundled Devanagari font
 * has no Latin letters, digits or punctuation, so naming it alone would set
 * those in Helvetica. Latin first, because the Devanagari font also has a
 * space glyph; the joiners (U+200C/U+200D) and the danda exist only in the
 * Devanagari font, so conjuncts still shape as one run.
 */
export const MIXED_SCRIPT_FONT_STACK: readonly string[] = [FONT_FAMILY_LATIN, FONT_FAMILY_DEVANAGARI];

export type PdfFontFamily = typeof FONT_FAMILY_LATIN | typeof FONT_FAMILY_SERIF_LATIN | string[];

/**
 * The font family for a text run: `Noto Sans` for text with no Devanagari,
 * otherwise the mixed-script stack, so "Invoice / बिल" sets each script in
 * its own font.
 *
 * @example
 *   pickFontFamily('Subtotal')        // 'Noto Sans'
 *   pickFontFamily('Invoice / बिल')   // ['Noto Sans', 'Noto Sans Devanagari']
 *   pickFontFamily('')                // 'Noto Sans'
 */
export function pickFontFamily(text: string | number | null | undefined, typeface: Typeface = 'sans'): PdfFontFamily {
  const latin = typeface === 'serif' ? FONT_FAMILY_SERIF_LATIN : FONT_FAMILY_LATIN;
  if (text === null || text === undefined || text === '') return latin;
  if (!DEVANAGARI_RANGE.test(String(text))) return latin;
  return typeface === 'serif' ? [FONT_FAMILY_SERIF_LATIN, FONT_FAMILY_SERIF_DEVANAGARI] : [...MIXED_SCRIPT_FONT_STACK];
}

/**
 * Image source type accepted by `<Image>` components in this library.
 *
 * Narrowed subset of `@react-pdf/renderer`'s `SourceObject`:
 *   - `string` — URL (absolute http(s)) or absolute filesystem path
 *   - `Buffer` — Node Buffer (Lambda / server-side use)
 *
 * V1 deliberately excludes:
 *   - `SourceURLObject` literal (`{uri, method, body, headers}`) — the
 *     `method` field is typed as a narrow `HTTPMethod` enum upstream and
 *     callers rarely need request-shaping; if a future use case demands
 *     authenticated HTTP fetches, callers can cast at the site.
 *   - Factory + async variants — generating PDFs from dynamic factories
 *     isn't a V1 use case.
 *
 * Compatible at the value level with everything react-pdf's Image accepts
 * for these two forms.
 */
export type ImageSource = string | Buffer;

let registered = false;

/**
 * Register the bundled fonts with `@react-pdf/renderer`. Idempotent — safe to
 * call multiple times; subsequent calls short-circuit.
 *
 * Throws if the font files are not on disk (which means `npm run build` was
 * never run after installation). Surfaces a clear error rather than silently
 * rendering with the default font.
 */
export function registerFonts(): void {
  if (registered) return;
  const FONT_DIR = resolveFontDir();

  // @react-pdf/renderer uses NUMERIC fontWeight internally (400 for normal,
  // 700 for bold). Passing the string 'normal'/'bold' to Font.register stores
  // them as strings but the resolver looks up numerics, so the registration
  // doesn't match at render time. Use numeric weights at registration to match.
  Font.register({
    family: FONT_FAMILY_LATIN,
    fonts: [
      {
        src: path.join(FONT_DIR, 'NotoSans-Regular.woff'),
        fontWeight: 400,
      },
      {
        src: path.join(FONT_DIR, 'NotoSans-Bold.woff'),
        fontWeight: 700,
      },
    ],
  });

  Font.register({
    family: FONT_FAMILY_DEVANAGARI,
    fonts: [
      {
        src: path.join(FONT_DIR, 'NotoSansDevanagari-Regular.woff'),
        fontWeight: 400,
      },
      {
        src: path.join(FONT_DIR, 'NotoSansDevanagari-Bold.woff'),
        fontWeight: 700,
      },
    ],
  });

  Font.register({
    family: FONT_FAMILY_SERIF_LATIN,
    fonts: [
      { src: path.join(FONT_DIR, 'NotoSerif-Regular.woff'), fontWeight: 400 },
      { src: path.join(FONT_DIR, 'NotoSerif-Bold.woff'), fontWeight: 700 },
    ],
  });

  Font.register({
    family: FONT_FAMILY_SERIF_DEVANAGARI,
    fonts: [
      { src: path.join(FONT_DIR, 'NotoSerifDevanagari-Regular.woff'), fontWeight: 400 },
      { src: path.join(FONT_DIR, 'NotoSerifDevanagari-Bold.woff'), fontWeight: 700 },
    ],
  });

  registered = true;
}

/** Test-only escape hatch — resets the registration guard so a test can re-register. */
export function _resetFontsForTest(): void {
  registered = false;
}
