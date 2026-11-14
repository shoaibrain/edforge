/**
 * Statement-of-account descriptor.
 *
 * Registers under the **`'FEE_STATEMENT'`** docType, which the `DocType` union
 * has reserved since C.0.4 — no new enum value needed. Same registration +
 * defaults pattern as the invoice and receipt descriptors; importing this file
 * is enough to make `getDescriptor('FEE_STATEMENT')` resolve.
 *
 * Defaults follow the established PABSON / GENERIC split:
 *   - PABSON  ⇒ BS+AD dual dates, EN+NE labels, south-asian numerals.
 *   - GENERIC ⇒ gregorian, EN only, western numerals.
 *
 * `showRestatementNotice` defaults **on** for both. A statement hands a family
 * one large number; without the disclaimer a parent reasonably reads it as a
 * fresh bill and pays it twice, or refuses it as a duplicate. Turning it off is
 * an operator decision.
 */

import { DEFAULT_LABEL_LANGUAGES } from '../core/i18n';
import {
  StatementPdf,
  type StatementTemplateConfig,
  type StatementDocumentData,
} from '../documents/StatementPdf';
import { registerDescriptor } from './registry';
import type { Archetype, ConfigurableField, TemplateDescriptor } from './types';

function statementDefaults(archetype: Archetype, _locale: string): StatementTemplateConfig {
  const isPabson = archetype === 'PABSON';
  return {
    pageSize: 'A4',
    orientation: 'portrait',
    margins: { top: 15, right: 15, bottom: 15, left: 15 },
    header: {
      showLogo: true,
      showSchoolName: true,
      showSchoolAddress: true,
      showContact: true,
      tagline: isPabson ? 'Education for All' : undefined,
    },
    footer: {
      text: undefined,
      showPageNumbers: true,
      // A statement is a record of account, not an authorisation — the office
      // issues it over the counter, so no signature block by default.
      showSignatureLine: false,
    },
    dateFormat: isPabson ? 'dual' : 'gregorian',
    numberFormat: isPabson ? 'south-asian' : 'western',
    currencyDisplay: 'iso-code',
    labelLanguages: isPabson ? (['en', 'ne'] as const) : DEFAULT_LABEL_LANGUAGES,
    columns: {
      date: true,
      description: true,
      charges: true,
      payments: true,
      balance: true,
    },
    totalsSection: {
      showPreviousBalance: true,
      showPeriodCharges: true,
      showPeriodPayments: true,
    },
    showRestatementNotice: true,
  };
}

/**
 * Editor-preview sample. Deliberately models the pilot case that prompted this
 * document: arrears carried in from paper records, then one month's tuition
 * charged on top — the shape that must NOT become a single invoice.
 */
function statementSampleData(archetype: Archetype, _locale: string): StatementDocumentData {
  const isPabson = archetype === 'PABSON';
  return {
    accountId: 'ACC-2026-000042',
    studentName: isPabson ? 'सरस्वती शर्मा' : 'Saraswati Sharma',
    gradeLevel: '8',
    periodFrom: '2026-10-18',
    periodTo: '2026-11-16',
    generatedAt: '2026-11-16T10:00:00Z',
    previousBalance: 22550,
    lines: [
      {
        date: '2026-10-20',
        description: isPabson ? 'ट्यूशन शुल्क — कार्तिक' : 'Tuition Fee — November',
        debit: 4100,
        credit: 0,
        balance: 26650,
      },
      {
        date: '2026-11-02',
        description: isPabson ? 'भुक्तानी प्राप्त' : 'Payment received',
        debit: 0,
        credit: 5000,
        balance: 21650,
      },
    ],
    periodCharges: 4100,
    periodPayments: 5000,
    closingBalance: 21650,
    breakdown: {
      grossCharges: 4100,
      adjustments: 0,
      writeOffs: 0,
      grossReceipts: 5000,
      voids: 0,
      refunds: 0,
    },
    openingBalanceRemaining: 17550,
    truncated: false,
    currency: isPabson ? 'NPR' : 'USD',
  };
}

/**
 * Field IDs are dot-paths into `StatementTemplateConfig`, matching the
 * convention the invoice and receipt descriptors established.
 *
 * `columns.date` and `columns.description` are not listed: a ledger row
 * without a date or a description is not a statement.
 */
const statementConfigurableFields: readonly ConfigurableField[] = [
  // Header (5)
  { path: 'header.showLogo', type: 'toggle', labelKey: 'field.header.showLogo' },
  { path: 'header.showSchoolName', type: 'toggle', labelKey: 'field.header.showSchoolName' },
  { path: 'header.showSchoolAddress', type: 'toggle', labelKey: 'field.header.showSchoolAddress' },
  { path: 'header.showContact', type: 'toggle', labelKey: 'field.header.showContact' },
  { path: 'header.tagline', type: 'text', labelKey: 'field.header.tagline' },
  // Columns (3 toggleable)
  { path: 'columns.charges', type: 'toggle', labelKey: 'field.columns.charges' },
  { path: 'columns.payments', type: 'toggle', labelKey: 'field.columns.payments' },
  { path: 'columns.balance', type: 'toggle', labelKey: 'field.columns.balance' },
  // Totals (3 toggleable; the total-due row is always shown)
  {
    path: 'totalsSection.showPreviousBalance',
    type: 'toggle',
    labelKey: 'field.totals.showPreviousBalance',
  },
  {
    path: 'totalsSection.showPeriodCharges',
    type: 'toggle',
    labelKey: 'field.totals.showPeriodCharges',
  },
  {
    path: 'totalsSection.showPeriodPayments',
    type: 'toggle',
    labelKey: 'field.totals.showPeriodPayments',
  },
  // Disclaimer (1)
  {
    path: 'showRestatementNotice',
    type: 'toggle',
    labelKey: 'field.statement.showRestatementNotice',
  },
  // Footer (2)
  { path: 'footer.showPageNumbers', type: 'toggle', labelKey: 'field.footer.showPageNumbers' },
  { path: 'footer.showSignatureLine', type: 'toggle', labelKey: 'field.footer.showSignatureLine' },
  // Localization (1)
  {
    path: 'dateFormat',
    type: 'select',
    labelKey: 'field.dateFormat',
    options: ['gregorian', 'bikram_sambat', 'dual'] as const,
  },
];

export const statementDescriptor: TemplateDescriptor<
  StatementDocumentData,
  StatementTemplateConfig
> = {
  docType: 'FEE_STATEMENT',
  i18nNamespace: 'statement',
  Component: StatementPdf,
  defaults: statementDefaults,
  sampleData: statementSampleData,
  configurableFields: statementConfigurableFields,
};

registerDescriptor(statementDescriptor);
