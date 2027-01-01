/**
 * The school's own paper: helpers every document uses to print the school's
 * letterhead, signatures, seal and footer the same way.
 *
 * `toPdfBranding` maps identity's `GET /schools/:schoolId/branding` answer
 * (the stored branding plus short-lived asset links) to `PdfBranding`, so
 * each service builds it the same way. The input is typed structurally:
 * the renderer does not depend on `@aibrains/shared-types`.
 */

import type { Lang } from './i18n';
import type { ImageSource, Typeface } from './fonts';
import type { PdfBranding, PdfSignatory, PdfSignatoryRole, PdfTemplateConfig } from '../descriptors/types';
import type { BrandedHeaderBranding, BrandedHeaderConfig } from '../primitives/BrandedHeader';

export interface SchoolBrandingSource {
  branding?: {
    formalName?: string;
    formalNameNe?: string;
    addressLines?: string[];
    addressLinesNe?: string[];
    phone?: string;
    email?: string;
    panNumber?: string;
    vatNumber?: string;
    tagline?: string;
    taglineNe?: string;
    headerLines?: Array<{ text: string; textNe?: string }>;
    colorPalette?: { primary: string; accent: string };
    signatories?: Array<{
      id: string;
      role: PdfSignatoryRole;
      title?: string;
      titleNe?: string;
      name?: string;
      nameNe?: string;
    }>;
    footerText?: string;
    footerTextNe?: string;
    typeface?: Typeface;
  } | null;
  urls?: {
    logo?: string;
    principalSignature?: string;
    letterheadBackground?: string;
    seal?: string;
    signatories?: Record<string, string>;
  };
}

/** PdfBranding from identity's branding answer; `schoolName` is the school's plain name, used when no formal name is set. */
export function toPdfBranding(source: SchoolBrandingSource | null | undefined, schoolName?: string): PdfBranding {
  const b = source?.branding ?? undefined;
  const urls = source?.urls ?? {};
  const signatories: PdfSignatory[] | undefined = b?.signatories?.map((s) => ({
    id: s.id,
    role: s.role,
    title: s.title,
    titleNe: s.titleNe,
    name: s.name,
    nameNe: s.nameNe,
    signatureSrc: urls.signatories?.[s.id] ?? (s.role === 'principal' ? urls.principalSignature : undefined),
  }));
  return {
    schoolName: b?.formalName || schoolName,
    schoolNameNe: b?.formalNameNe,
    formalName: b?.formalName,
    addressLines: b?.addressLines,
    addressLinesNe: b?.addressLinesNe,
    phone: b?.phone,
    email: b?.email,
    panNumber: b?.panNumber,
    vatNumber: b?.vatNumber,
    tagline: b?.tagline,
    taglineNe: b?.taglineNe,
    headerLines: b?.headerLines,
    primaryColor: b?.colorPalette?.primary,
    accentColor: b?.colorPalette?.accent,
    logoSrc: urls.logo,
    principalSignatureSrc: urls.principalSignature,
    letterheadBackgroundSrc: urls.letterheadBackground,
    sealSrc: urls.seal,
    signatories: signatories && signatories.length > 0 ? signatories : undefined,
    footerText: b?.footerText,
    footerTextNe: b?.footerTextNe,
    typeface: b?.typeface,
  };
}

/**
 * Only the school-paper fields of `toPdfBranding` (Nepali letterhead, extra
 * lines, seal, signatories, footer, typeface), for a renderer that builds the
 * older fields itself and must keep them exactly as they were.
 */
export function schoolPaperFields(
  source: SchoolBrandingSource | null | undefined,
): Pick<PdfBranding, 'schoolNameNe' | 'addressLinesNe' | 'taglineNe' | 'headerLines' | 'sealSrc' | 'signatories' | 'footerText' | 'footerTextNe' | 'typeface'> {
  const b = toPdfBranding(source);
  return {
    schoolNameNe: b.schoolNameNe,
    addressLinesNe: b.addressLinesNe,
    taglineNe: b.taglineNe,
    headerLines: b.headerLines,
    sealSrc: b.sealSrc,
    signatories: b.signatories,
    footerText: b.footerText,
    footerTextNe: b.footerTextNe,
    typeface: b.typeface,
  };
}

/** The school's name in the paper's language: the Nepali one on a Nepali paper, when the school has given it. */
export function schoolNameIn(branding: PdfBranding, lang: Lang): string {
  const own = branding.formalName ?? branding.schoolName ?? '';
  return lang === 'ne' ? branding.schoolNameNe || own : own;
}

/** `en`, `ne` or `both`, from a template's label languages. */
export function scriptOf(langs: readonly Lang[] | undefined): 'en' | 'ne' | 'both' {
  if (!langs) return 'en';
  const en = langs.includes('en');
  const ne = langs.includes('ne');
  if (en && ne) return 'both';
  return ne ? 'ne' : 'en';
}

/** The header's branding and config for a document, with the template's overrides applied. */
export function letterheadOf(
  branding: PdfBranding,
  template: Pick<PdfTemplateConfig, 'header' | 'brandingOverrides' | 'labelLanguages'>,
): { branding: BrandedHeaderBranding; config: BrandedHeaderConfig } {
  const o = template.brandingOverrides;
  const script = scriptOf(template.labelLanguages);
  const tagline = template.header.tagline ?? (script === 'ne' ? branding.taglineNe : branding.tagline);
  return {
    branding: {
      logoSrc: o?.logoSrc ?? branding.logoSrc,
      schoolName: o?.schoolName ?? branding.schoolName,
      schoolNameNe: o?.schoolNameNe ?? branding.schoolNameNe,
      addressLines: o?.addressLines ?? branding.addressLines,
      addressLinesNe: o?.addressLinesNe ?? branding.addressLinesNe,
      headerLines: o?.headerLines ?? branding.headerLines,
      phone: branding.phone,
      email: branding.email,
      typeface: o?.typeface ?? branding.typeface,
    },
    config: {
      showLogo: template.header.showLogo,
      showSchoolName: template.header.showSchoolName,
      showSchoolAddress: template.header.showSchoolAddress,
      showContact: template.header.showContact,
      tagline,
      primaryColor: o?.primaryColor ?? branding.primaryColor,
      script,
    },
  };
}

/** The footer line: the template's own text, else the school's, in the document's first language. */
export function footerTextOf(
  branding: PdfBranding,
  template: Pick<PdfTemplateConfig, 'footer' | 'labelLanguages'>,
): string | undefined {
  if (template.footer.text) return template.footer.text;
  return template.labelLanguages?.[0] === 'ne'
    ? branding.footerTextNe ?? branding.footerText
    : branding.footerText ?? branding.footerTextNe;
}

/**
 * The signatories for a document, in order. With `ids`, those signatories
 * the school has, in the given order; without, the principal. A school
 * that has only the older single principal signature still gets it.
 */
export function pickSignatories(branding: PdfBranding, ids?: readonly string[]): PdfSignatory[] {
  const list = branding.signatories ?? [];
  const legacyPrincipal: PdfSignatory | undefined = branding.principalSignatureSrc
    ? { id: 'principal', role: 'principal', signatureSrc: branding.principalSignatureSrc }
    : undefined;
  if (ids && ids.length > 0) {
    const picked = ids
      .map((id) => list.find((s) => s.id === id) ?? (id === 'principal' && !list.some((s) => s.role === 'principal') ? legacyPrincipal : undefined))
      .filter((s): s is PdfSignatory => !!s);
    return picked;
  }
  const principal = list.find((s) => s.role === 'principal') ?? legacyPrincipal;
  return principal ? [principal] : [];
}

/** The signature image for the principal, from the signatory list or the older field. */
export function principalSignatureOf(branding: PdfBranding): ImageSource | undefined {
  return branding.signatories?.find((s) => s.role === 'principal')?.signatureSrc ?? branding.principalSignatureSrc;
}
