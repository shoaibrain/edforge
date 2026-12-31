/**
 * i18n helper for document labels.
 *
 * Translations live in JSON bundles under `src/i18n/{lang}/{namespace}.json`,
 * loaded statically at module init via `resolveJsonModule`. The bundle ships
 * with the package; consumers never load external translation files.
 *
 * Fallback rules:
 *   - Missing key in target language → fall back to English.
 *   - Missing key in English → return the key itself (visible breadcrumb in
 *     the rendered PDF, surfacing the gap to whoever's reviewing).
 *   - Missing namespace → behaves as missing key.
 *
 * Interpolation: simple `{var}` placeholders. Non-string values are coerced
 * via String(value); undefined/null become empty string.
 *
 * V1 languages: `'en'` + `'ne'`. Namespaces are added per-doc-type as their
 * descriptors land:
 *   - `'common'` (Sprint C.0.2)
 *   - `'invoice'` (Sprint C.1.1)
 *   - future: `'receipt'` (C.1.2), `'report-card'` (C.3.1), `'admit-card'` (C.5.1)
 */

import enCommon from '../i18n/en/common.json';
import neCommon from '../i18n/ne/common.json';
import enInvoice from '../i18n/en/invoice.json';
import neInvoice from '../i18n/ne/invoice.json';
import enReceipt from '../i18n/en/receipt.json';
import neReceipt from '../i18n/ne/receipt.json';
import enStatement from '../i18n/en/statement.json';
import neStatement from '../i18n/ne/statement.json';
import enClassList from '../i18n/en/classList.json';
import neClassList from '../i18n/ne/classList.json';
import enCertificate from '../i18n/en/certificate.json';
import neCertificate from '../i18n/ne/certificate.json';
import enGradeSheet from '../i18n/en/gradeSheet.json';
import neGradeSheet from '../i18n/ne/gradeSheet.json';
import enIdCard from '../i18n/en/idCard.json';
import neIdCard from '../i18n/ne/idCard.json';
import enAdmitCard from '../i18n/en/admitCard.json';
import neAdmitCard from '../i18n/ne/admitCard.json';
import enSeatPlan from '../i18n/en/seatPlan.json';
import neSeatPlan from '../i18n/ne/seatPlan.json';
import enInvigilation from '../i18n/en/invigilation.json';
import neInvigilation from '../i18n/ne/invigilation.json';
import enCreditNote from '../i18n/en/creditNote.json';
import neCreditNote from '../i18n/ne/creditNote.json';
import enDaySheet from '../i18n/en/daySheet.json';
import neDaySheet from '../i18n/ne/daySheet.json';
import enExamRoutine from '../i18n/en/examRoutine.json';
import neExamRoutine from '../i18n/ne/examRoutine.json';

/** Supported document languages in V1. */
export type Lang = 'en' | 'ne';

/** The GENERIC descriptors' `labelLanguages`; also what a document uses when a stored template has none. */
export const DEFAULT_LABEL_LANGUAGES: readonly [Lang] = ['en'];

/**
 * A template's `labelLanguages`, or DEFAULT_LABEL_LANGUAGES when a stored
 * row lacks it or holds an empty list (which would otherwise fail every
 * render of that document type for the school).
 */
export function resolveLabelLanguages(langs: readonly Lang[] | undefined): readonly Lang[] {
  return Array.isArray(langs) && langs.length > 0 ? langs : DEFAULT_LABEL_LANGUAGES;
}

/**
 * Supported translation namespaces in V1. New doc types append here AND
 * add a bundle entry to BUNDLES below; the loader is otherwise additive.
 */
export type Namespace = 'common' | 'invoice' | 'receipt' | 'statement' | 'classList' | 'certificate' | 'gradeSheet' | 'idCard' | 'admitCard' | 'seatPlan' | 'invigilation' | 'examRoutine' | 'creditNote' | 'daySheet';

type Bundle = Record<string, string>;
type LangBundles = Record<Namespace, Bundle>;

const BUNDLES: Record<Lang, LangBundles> = {
  en: { common: enCommon, invoice: enInvoice, receipt: enReceipt, statement: enStatement, classList: enClassList, certificate: enCertificate, gradeSheet: enGradeSheet, idCard: enIdCard, admitCard: enAdmitCard, seatPlan: enSeatPlan, invigilation: enInvigilation, examRoutine: enExamRoutine, daySheet: enDaySheet, creditNote: enCreditNote },
  ne: { common: neCommon, invoice: neInvoice, receipt: neReceipt, statement: neStatement, classList: neClassList, certificate: neCertificate, gradeSheet: neGradeSheet, idCard: neIdCard, admitCard: neAdmitCard, seatPlan: neSeatPlan, invigilation: neInvigilation, examRoutine: neExamRoutine, daySheet: neDaySheet, creditNote: neCreditNote },
};

/** Default fallback language when target language is missing a key. */
const FALLBACK_LANG: Lang = 'en';

/**
 * Translate a key.
 *
 * @example
 *   t('common', 'subtotal', 'ne')                  // → 'उप-योग'
 *   t('common', 'pageOf', 'en', {page: 1, total: 3}) // → 'Page 1 of 3'
 *   t('common', 'nonexistentKey', 'ne')             // → 'nonexistentKey' (and absent from EN too)
 */
export function t(
  namespace: Namespace,
  key: string,
  lang: Lang,
  vars?: Record<string, string | number | undefined | null>,
): string {
  const raw =
    BUNDLES[lang]?.[namespace]?.[key] ??
    BUNDLES[FALLBACK_LANG]?.[namespace]?.[key] ??
    key;

  if (!vars) return raw;

  return raw.replace(/\{(\w+)\}/g, (match, varName: string) => {
    const value = vars[varName];
    return value === undefined || value === null ? '' : String(value);
  });
}

/**
 * Render the same key in two languages side-by-side. Used when a template
 * has `labelLanguages: ['en', 'ne']` (dual-language mode).
 *
 * @example
 *   tDual('common', 'subtotal', ['en', 'ne'])  // → { primary: 'Subtotal', secondary: 'उप-योग' }
 */
export function tDual(
  namespace: Namespace,
  key: string,
  langs: [Lang, Lang],
  vars?: Record<string, string | number | undefined | null>,
): { primary: string; secondary: string } {
  return {
    primary: t(namespace, key, langs[0], vars),
    secondary: t(namespace, key, langs[1], vars),
  };
}
