/**
 * Receipt PDF renderer — Sprint C.1.6.
 *
 * Mirror of `invoice-pdf.renderer.ts` (C.1.5) for the RECEIPT docType.
 * Pure function: `(payment, invoice, branding, urls, templateConfig, locale)
 * → Buffer`. No I/O. Maps finance-side persisted state onto the
 * `<ReceiptPdf>` React component shipped by `@aibrains/pdf-renderer`.
 *
 * **Why payment + invoice both?** Receipts are derived from a completed
 * payment, but the line-item detail + student metadata live on the
 * invoice the payment satisfies. The existing `getReceipt()` JSON
 * endpoint already does this join (payments.service.ts:372-415) — we
 * duplicate the projection here rather than calling `getReceipt()`
 * because:
 *   1. `getReceipt()` returns `Receipt` (JSON-API shape) which is lossy
 *      vs. what the PDF can render (no academicYear / gradeLevel /
 *      billingPeriod).
 *   2. Reuse would pin a service-to-service coupling in the wrong
 *      direction (renderer depending on the JSON DTO shape).
 *
 * **Status mapping** — `input.state` (see `receipt-state.ts`): a voided
 * payment (`cancelled`) renders with the VOIDED watermark, a fully refunded
 * one with REFUNDED, a partially refunded one without a watermark (it still
 * stands for the money kept); the last two and a void also get a notes line
 * with the date and amount. Without a state the receipt is a plain `'paid'`.
 *
 * **React.createElement vs JSX:** Same `.ts` (no `.tsx`) discipline as
 * C.1.5 — keeps finance webpack pipeline untouched.
 */

import { pdfRenderer, reactPdf } from '@app/common-utils/lazy-pdf';
import * as React from 'react';
import type { DocumentProps } from '@react-pdf/renderer';
import type { ReceiptTemplateConfig, ReceiptDocumentData, PdfBranding, PdfLocaleSettings } from '@aibrains/pdf-renderer';
import { localIsoDate } from '@app/common-utils';
import type { PaymentEntity } from '../common/entities/payment.entity';
import type { InvoiceEntity } from '../common/entities/invoice.entity';
import type {
  SchoolBrandingResponse,
  BrandingAssetUrls,
} from '../common/services/identity-client.service';

import { previousBalanceLabel, receiptInvoiceLabel } from './receipt-sources';
import { gatewayDisplayName } from './gateway-display';
import { receiptStateNote, type ReceiptState } from './receipt-state';
import { creditedAtReceipt } from './receipt-credits';

export interface RenderReceiptInput {
  /** The public check address the paper's code opens; absent while the switch is off. */
  verifyUrl?: string;
  /** Source-of-truth payment: one that completed, possibly voided or refunded since (`state`). */
  payment: PaymentEntity;
  /** Voided / refunded since it was taken; absent = a plain completed receipt. */
  state?: ReceiptState;
  /**
   * Invoice the payment satisfies — supplies line items + student metadata.
   * Absent only for a payment that went to no invoice at all (a previous
   * balance); `schoolName` then supplies the letterhead name.
   */
  invoice?: InvoiceEntity;
  /** Letterhead school name when there is no invoice to take it from. */
  schoolName?: string;
  /**
   * Previous-balance (opening balance) legs of a payment with no top-level
   * invoice, one row each. They render as line items beside
   * `multiTargetBreakdown`'s invoice rows.
   */
  previousBalanceBreakdown?: Array<{ studentName: string; amount: number }>;
  /** Identity-side branding sub-document; `null` when school hasn't configured. */
  branding: SchoolBrandingResponse | null;
  /** Short-lived signed S3 URLs for branding assets (10-min TTL). */
  urls: BrandingAssetUrls | undefined;
  /** Receipt template config — from `IdentityClient.getCurrentTemplate('RECEIPT', ...)`. */
  templateConfig: ReceiptTemplateConfig;
  /** BCP-47 locale for `formatCurrency`. */
  locale: string;
  /** The school's IANA zone, for the days printed on the receipt; absent = UTC. */
  timeZone?: string | null;
  /**
   * Operator-facing school roll number (primary student identifier on the
   * receipt). Sourced from academics via IdentityClient.getStudentInfo —
   * never the internal `studentId` UUID.
   */
  studentNumber?: string;
  /** CEHRD/IEMIS government identifier (secondary — for official reconciliation). */
  emisStudentId?: string;
  /** Account balance just after this payment; omitted when it is not known. */
  balanceAfter?: number;
  /**
   * EPIC-FB FB-4.5 — multi-target family payment context. REQUIRED when
   * the payment carries ≥2 invoice applications (the renderer throws
   * otherwise — it cannot invent sibling invoice numbers). When set:
   *   - `invoice` is the FIRST target (school/branding/year context only)
   *   - line items render one breakdown row per entry (invoiceNumber +
   *     student + allocated amount); per-invoice tax/discount detail
   *     stays on the individual invoices
   *   - totals collapse to the payment amount
   * Entries must arrive in application order.
   */
  multiTargetBreakdown?: Array<{
    invoiceId: string;
    invoiceNumber: string;
    studentName: string;
    amount: number;
  }>;
}

/**
 * Render a payment receipt to a PDF buffer. Pure function.
 *
 * Maps:
 *   - `payment.receiptNumber || synthesized fallback` → ReceiptDocumentData.receiptNumber
 *   - `payment.gateway → gatewayDisplayName(...)` → paymentMethod
 *   - `payment.gatewayTransactionId ?? payment.paymentId` → transactionId
 *   - `payment.paidBy` → paidBy, the recorder's name; never the student's
 *   - `payment.metadata.payerName` → a "Paid by" note, when recorded
 *   - `invoice.lineItems` → ReceiptDocumentData.lineItems (project the
 *     subset of fields ReceiptDocumentData needs)
 *   - `invoice` totals → same totals on ReceiptDocumentData
 *   - `payment.amount` → ReceiptDocumentData.paidAmount (DISTINCT from
 *     invoice.grandTotal — supports partial payments where the receipt
 *     reports the actual transferred amount)
 *   - `invoice.{subtotal − discountTotal}` → taxableAmount (the base
 *     against which VAT was applied)
 *   - `invoice.taxTotal` → taxAmount
 *   - `branding` (PAN/VAT/etc.) → PdfBranding (school-level overrides)
 */
/**
 * Pilot Onboarding Hardening Sprint PD.2.4 — build the receipt's
 * `notes` body when a payment carries a per-target allocation split
 * (PD.2.1 `payment.applications`).
 *
 * V1 surfaces the breakdown via the existing `ReceiptDocumentData.notes`
 * field — already rendered on the template at L462 of ReceiptPdf.tsx.
 * Avoids a pdf-renderer package bump for the pilot. V1.5 may extend
 * `ReceiptDocumentData` with a structured `applications` field + a
 * dedicated "Applied to" section.
 *
 * Returns undefined for legacy payments (no `applications`) and for
 * payments with a single invoice-only application — the existing
 * single-invoice layout already carries the full context.
 */
function buildApplicationsNote(
  payment: PaymentEntity,
  invoice: InvoiceEntity | undefined,
  formatAmount: (n: number) => string,
  multiTargetNumbersById?: Map<string, string>,
  previousBalanceShownAsRows = false,
): string | undefined {
  if (!payment.applications || payment.applications.length === 0) return undefined;

  // Pure single-invoice payment — the existing receipt body already
  // names the invoice in `invoiceNumber`; no extra note needed.
  if (
    payment.applications.length === 1
    && payment.applications[0].targetType === 'invoice'
  ) {
    return undefined;
  }

  // Phase C CORR-6 fix — defensive assertion against data corruption.
  // Every invoice application must resolve to a KNOWN invoice: the
  // supplied single `invoice` on legacy/split payments, or an entry of
  // the FB-4.5 multi-target breakdown. Pre-fix the renderer blindly
  // substituted `invoice.invoiceNumber` for ANY invoice application's id
  // without checking — a mismatched application (data corruption,
  // mis-keyed foreign keys) would silently render the wrong invoice
  // number on the operator's receipt. Throw early instead of
  // mis-attributing.
  for (const app of payment.applications) {
    if (app.targetType !== 'invoice') continue;
    const known = multiTargetNumbersById
      ? multiTargetNumbersById.has(app.invoiceId)
      : app.invoiceId === invoice?.invoiceId;
    if (!known) {
      throw new Error(
        `Receipt rendering integrity check failed: payment ${payment.paymentId} `
        + `has an invoice application referencing invoiceId=${app.invoiceId} `
        + `but the renderer was supplied `
        + (multiTargetNumbersById
          ? `a breakdown covering [${[...multiTargetNumbersById.keys()].join(', ')}]. `
          : `invoice=${invoice?.invoiceId}. `)
        + `Refusing to render rather than silently mis-attribute the receipt.`,
      );
    }
  }

  // The rows already itemise every leg; a note would repeat them.
  if (previousBalanceShownAsRows) return undefined;

  const lines = payment.applications.map(app => {
    if (app.targetType === 'invoice') {
      const invoiceNumber = multiTargetNumbersById?.get(app.invoiceId) ?? invoice?.invoiceNumber;
      return `${formatAmount(app.amount)} to invoice ${invoiceNumber}`;
    }
    return `${formatAmount(app.amount)} to previous dues`;
  });
  return `Applied: ${lines.join('; ')}.`;
}

/** The receipt's content, before any drawing. Exported so the mapping can be tested directly. */
export function buildReceiptDocumentData(input: RenderReceiptInput): ReceiptDocumentData {
  const { payment, locale, studentNumber, emisStudentId } = input;
  const multiTargetBreakdown = input.multiTargetBreakdown ?? [];
  const previousBalanceBreakdown = input.previousBalanceBreakdown ?? [];

  // FB-4.5 — a multi-target family payment (≥2 invoice applications, null
  // top-level invoiceId) cannot render from a single invoice's line items;
  // the caller MUST supply the breakdown. Fail loud, not wrong.
  const invoiceAppCount = (payment.applications ?? []).filter(a => a.targetType === 'invoice').length;
  if (invoiceAppCount >= 2 && multiTargetBreakdown.length === 0) {
    throw new Error(
      `Receipt rendering failed: payment ${payment.paymentId} targets ${invoiceAppCount} invoices `
      + `but no multiTargetBreakdown was supplied to the renderer.`,
    );
  }
  // A receipt of an ALLOCATION (one row per invoice or previous balance the
  // money went to) rather than of one invoice's line items.
  const isMultiTarget = multiTargetBreakdown.length > 0 || previousBalanceBreakdown.length > 0;
  if (!isMultiTarget && !input.invoice) {
    throw new Error(
      `Receipt rendering failed: payment ${payment.paymentId} was given neither an invoice `
      + `nor a breakdown of what it was applied to.`,
    );
  }
  // Only read outside allocation mode, where the check above guarantees it.
  const invoice = input.invoice as InvoiceEntity;
  const allocationRows = [
    ...multiTargetBreakdown.map(b => ({
      description: `Invoice ${b.invoiceNumber} — ${b.studentName}`,
      studentName: b.studentName,
      amount: b.amount,
    })),
    ...previousBalanceBreakdown.map(b => ({
      description: [previousBalanceLabel(locale), b.studentName].filter(Boolean).join(' — '),
      studentName: b.studentName,
      amount: b.amount,
    })),
  ];

  const taxableAmount = isMultiTarget ? 0 : invoice.subtotal - invoice.discountTotal;

  // PD.2.4 — currency is the same across invoice + payment + opening
  // balance (validated at recordManualPayment). Format with a stable
  // 2-decimal shape for receipt readability — locale-aware grouping
  // pulls from `Intl.NumberFormat`.
  const formatAmount = (n: number): string =>
    `${payment.currency} ${new Intl.NumberFormat(locale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(n)}`;

  const applicationsNote = buildApplicationsNote(
    payment,
    invoice,
    formatAmount,
    isMultiTarget
      ? new Map(multiTargetBreakdown.map(b => [b.invoiceId, b.invoiceNumber]))
      : undefined,
    previousBalanceBreakdown.length > 0,
  );

  // FB-4.5 — multi-target projections. Line items become one breakdown
  // row per target ("Invoice {n} — {student}"); the payment-level totals
  // collapse to the allocated sum (a payment receipt reports money
  // received — per-invoice tax/discount detail stays on each invoice).
  const multiAllocated = allocationRows.reduce((s, b) => s + b.amount, 0);
  // A date entered by hand is already a day; a recorded instant is read on the school's clock.
  const schoolDay = (at: string) => (at.includes('T') ? localIsoDate(input.timeZone, new Date(at)) : at);
  // Void and refund days read as the payment date does, in the school's calendar.
  const stateNote = input.state
    ? receiptStateNote(input.state, formatAmount, (at) => pdfRenderer().formatDate(schoolDay(at), input.templateConfig.dateFormat, locale))
    : undefined;
  // #1484 — fee-line discounts given with this payment; not money received.
  const discountsNote = payment.discounts && payment.discounts.length > 0
    ? ['Discounts given with this payment (not money received):',
      ...payment.discounts.map(d => `${d.description}: -${formatAmount(d.reduction)} (${d.reason})`)].join('\n')
    : undefined;
  const payerName = typeof payment.metadata?.payerName === 'string' ? payment.metadata.payerName.trim() : '';
  const payerNote = payerName ? `Paid by: ${payerName}` : undefined;
  const notes = [stateNote, payerNote, applicationsNote, discountsNote].filter(Boolean).join('\n') || undefined;
  const multiStudentNames = [...new Set(allocationRows.map(b => b.studentName))].filter(Boolean).join(', ');

  const data: ReceiptDocumentData = {
    receiptNumber: payment.receiptNumber ?? `RCP-${payment.paymentId.substring(0, 8)}`,
    paidDate: schoolDay(payment.paidAt ?? payment.createdAt),
    invoiceNumber: !isMultiTarget ? invoice.invoiceNumber : receiptInvoiceLabel(multiTargetBreakdown, locale),
    transactionId: payment.gatewayTransactionId ?? payment.paymentId,
    paymentMethod: gatewayDisplayName(payment.gateway),
    // Printed as "Recorded By": the caller passes the recorder's name. Empty leaves the line out.
    paidBy: payment.paidBy || '',
    studentName: isMultiTarget ? multiStudentNames : invoice.studentName,
    studentNumber,
    emisStudentId,
    // Multi-target payments span students/grades — no single grade to show.
    gradeLevel: isMultiTarget ? undefined : invoice.gradeLevel,
    academicYear: input.invoice?.academicYear,
    billingPeriod: isMultiTarget ? undefined : invoice.billingPeriod,
    lineItems: isMultiTarget
      ? allocationRows.map((b) => ({
          description: b.description,
          amount: b.amount,
          taxAmount: 0,
          total: b.amount,
        }))
      : invoice.lineItems.map((li) => ({
          description: li.description,
          amount: li.amount,
          taxAmount: li.taxAmount,
          total: li.total,
          // ReceiptLineItem doesn't surface quantity/discount/taxRate to the
          // renderer (the receipt template's LineItemTable shows only 4
          // columns); pass-through anyway since `LineItem` is structurally
          // typed and the renderer ignores fields not in its template config.
          quantity: li.quantity,
          discount: li.discount,
          taxRate: li.taxRate,
        })),
    subtotal: isMultiTarget ? multiAllocated : invoice.subtotal,
    taxTotal: isMultiTarget ? 0 : invoice.taxTotal,
    discountTotal: isMultiTarget ? 0 : invoice.discountTotal,
    grandTotal: isMultiTarget ? payment.amount : invoice.grandTotal,
    amountCredited: isMultiTarget ? undefined : creditedAtReceipt(invoice, payment) || undefined,
    // paidAmount is the actual transferred amount — equals grandTotal for
    // full-pay (the typical case) but distinct for partial-pay where a
    // future PR would render a separate `outstandingBalance` line.
    paidAmount: payment.amount,
    ...(input.verifyUrl ? { check: { url: input.verifyUrl } } : {}),
    currency: payment.currency,
    ...(input.balanceAfter !== undefined ? { balanceAfter: input.balanceAfter } : {}),
    taxableAmount: isMultiTarget ? multiAllocated : taxableAmount,
    taxAmount: isMultiTarget ? 0 : invoice.taxTotal,
    // PD.2.4 — surface split-allocation breakdown via the existing
    // `notes` field (renders at ReceiptPdf.tsx:462). Single-invoice
    // payments + pre-PD payments produce undefined → notes block hidden.
    ...(notes ? { notes } : {}),
    status: input.state?.status === 'cancelled' ? 'voided' : input.state?.status === 'refunded' ? 'refunded' : 'paid',
  };

  return data;
}

export async function renderReceiptToPdfBuffer(input: RenderReceiptInput): Promise<Buffer> {
  const { payment, branding, urls, templateConfig, locale } = input;
  const data = buildReceiptDocumentData(input);

  const pdfBranding: PdfBranding = {
    schoolName: branding?.formalName || input.invoice?.schoolName || input.schoolName || '',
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
    // **V1 letterhead-deferred** (Path E decision 2026-05-27 PM) — mirrors
    // the invoice-pdf.renderer.ts comment. Custom letterhead PNGs are not
    // forwarded to the renderer in V1; <BrandedHeader> + <BrandedFooter>
    // are the canonical chrome. Returns in V1.5 alongside the C.2 Template
    // Editor + live preview.
  };

  const settings: PdfLocaleSettings = {
    defaultLocale: locale,
    defaultCurrency: payment.currency,
    defaultCalendarSystem:
      templateConfig.dateFormat === 'gregorian' ? 'gregorian' : 'bikram_sambat',
  };

  const element = React.createElement(pdfRenderer().ReceiptPdf, {
    data,
    template: templateConfig,
    branding: pdfBranding,
    settings,
  });

  // Same cast-at-boundary rationale as invoice-pdf.renderer.ts — strict
  // `ReactElement<DocumentProps>` vs the FC-wrapped element type.
  return reactPdf().renderToBuffer(element as unknown as React.ReactElement<DocumentProps>);
}
