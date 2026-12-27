/**
 * Statement-of-account PDF renderer.
 *
 * Pure function: `(statement, schoolName, branding, urls, templateConfig,
 * locale) → Buffer`. No I/O, no DDB, no S3. Its only job is to project the
 * finance-side `AccountStatement` onto the `<StatementPdf>` component shipped
 * by `@aibrains/pdf-renderer`. Mirrors `invoices/invoice-pdf.renderer.ts`
 * deliberately — same shape, so the two stay comparable.
 *
 * Ships as `.ts`, not `.tsx`, and uses `React.createElement` for the same
 * reason the invoice renderer does: it keeps finance's Nest webpack build free
 * of a JSX loader.
 */

import { pdfRenderer, reactPdf } from '@app/common-utils/lazy-pdf';
import * as React from 'react';
import type { DocumentProps } from '@react-pdf/renderer';
import type { StatementTemplateConfig, StatementDocumentData, PdfBranding, PdfLocaleSettings } from '@aibrains/pdf-renderer';
import type { AccountStatement } from '@aibrains/shared-types';
import type {
  SchoolBrandingResponse,
  BrandingAssetUrls,
} from '../common/services/identity-client.service';
// The pre-warm memo guards @react-pdf/layout's process-wide yoga singleton,
// not anything invoice-specific, so this renderer shares it rather than
// duplicating the fix. See the long note on its definition for the race.
import { prewarmInvoiceRenderer } from '../invoices/invoice-pdf.renderer';

export interface RenderStatementInput {
  statement: AccountStatement;
  /** Current school name — the statement carries no snapshot of its own. */
  schoolName: string;
  branding: SchoolBrandingResponse | null;
  urls?: BrandingAssetUrls;
  templateConfig: StatementTemplateConfig;
  locale: string;
  studentNumber?: string;
  /** The public address that checks this paper, when it has one. */
  verifyUrl?: string;
}

export async function renderStatementToPdfBuffer(
  input: RenderStatementInput,
): Promise<Buffer> {
  const { statement, schoolName, branding, urls, templateConfig, locale } = input;

  await prewarmInvoiceRenderer();

  const data: StatementDocumentData = {
    accountId: statement.accountId,
    studentNumber: input.studentNumber,
    // Prefer the authoritative full name resolved from academics; the
    // account's denormalized `studentName` drops middle names and does not
    // follow a later edit of the student record.
    studentName: statement.studentFullName ?? statement.studentName,
    gradeLevel: statement.gradeLevel,
    periodFrom: statement.periodFrom,
    periodTo: statement.periodTo,
    generatedAt: statement.generatedAt,
    statementDate: statement.statementDate,
    previousBalance: statement.previousBalance,
    lines: statement.lines.map((line) => ({
      date: line.date,
      effectiveDate: line.effectiveDate,
      receivedDate: line.receivedDate,
      description: line.description,
      debit: line.debit,
      credit: line.credit,
      balance: line.balance,
    })),
    periodCharges: statement.periodCharges,
    periodPayments: statement.periodPayments,
    closingBalance: statement.closingBalance,
    ...(statement.grossCharges !== undefined
      ? {
          breakdown: {
            grossCharges: statement.grossCharges,
            adjustments: statement.adjustments ?? 0,
            writeOffs: statement.writeOffs ?? 0,
            grossReceipts: statement.grossReceipts ?? 0,
            creditAdjustments: statement.creditAdjustments ?? 0,
            voids: statement.voids ?? 0,
            refunds: statement.refunds ?? 0,
          },
        }
      : {}),
    openingBalanceRemaining: statement.openingBalanceRemaining,
    truncated: statement.truncated,
    currency: statement.currency,
    ...(input.verifyUrl ? { check: { url: input.verifyUrl } } : {}),
  };

  // Branding cascade identical to the invoice renderer's: operator-customized
  // fields over the persisted school record, signed asset URLs only (raw S3
  // keys never reach the renderer), and `letterheadBackgroundSrc` deliberately
  // not wired — V1 letterhead-deferred, see the invoice renderer's note.
  const pdfBranding: PdfBranding = {
    schoolName,
    formalName: branding?.formalName,
    addressLines: branding?.addressLines,
    phone: branding?.phone,
    email: branding?.email,
    panNumber: branding?.panNumber,
    vatNumber: branding?.vatNumber,
    tagline: branding?.tagline,
    primaryColor: branding?.colorPalette?.primary,
    accentColor: branding?.colorPalette?.accent,
    logoSrc: urls?.logo,
    principalSignatureSrc: urls?.principalSignature,
    ...pdfRenderer().schoolPaperFields({ branding, urls }),
  };

  const settings: PdfLocaleSettings = {
    defaultLocale: locale,
    defaultCurrency: statement.currency,
    defaultCalendarSystem:
      templateConfig.dateFormat === 'gregorian' ? 'gregorian' : 'bikram_sambat',
  };

  const element = React.createElement(pdfRenderer().StatementPdf, {
    data,
    template: templateConfig,
    branding: pdfBranding,
    settings,
  });

  // Same boundary cast as the invoice renderer: `renderToBuffer` demands a
  // Document-rooted element and TypeScript cannot see through the React.FC
  // wrapper to know that `StatementPdf` returns one. Safe — every render
  // canary in the package's statement-pdf spec exercises it.
  return reactPdf().renderToBuffer(element as unknown as React.ReactElement<DocumentProps>);
}
