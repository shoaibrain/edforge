/**
 * @aibrains/pdf-renderer — EdForge PDF rendering library.
 *
 * Sprint C.0.2 ships core utilities (theme tokens, i18n helper, date/currency
 * /number format helpers). Bikram Sambat support comes via `@aibrains/shared-types`.
 *
 * Shipped:
 *   - C.0.2: core utilities (fonts + theme + i18n + format)
 *   - C.0.3: layout primitives + reusable components + Devanagari R45 canary
 *   - C.0.4: TemplateDescriptor<T> generic + per-docType registry
 *   - C.1.1: <InvoicePdf> document + invoice descriptor + invoice i18n
 *   - C.1.2: <ReceiptPdf> document + receipt descriptor + receipt i18n
 *
 * Sprint C.1.3+: server-side PdfTemplatesService + finance render endpoints,
 *                <ReportCardPdf> (C.3.1), <AdmitCardPdf> (C.5.1), …
 *
 * Design source of truth: docs/pilot-greenlight/c-epic-pdf-generation-design.md
 */

export const PDF_RENDERER_PACKAGE_VERSION = '0.11.1';

// Core + primitives + components + descriptor registry from Sprint C.0.
export * from './core';
export * from './primitives';
export * from './components';
export * from './descriptors';

// C.1.1 — first concrete document. Importing this module's descriptor file
// has the side-effect of self-registering it with the registry. Consumers
// that only `import '@aibrains/pdf-renderer'` (the package root) get
// `getDescriptor('INVOICE')` working transitively.
import './descriptors/invoice';
export { InvoicePdf, totalDueSummary, buildTotalDueLabels } from './documents/InvoicePdf';
export type {
  InvoiceTemplateConfig,
  InvoiceDocumentData,
  TotalDueSummary,
  TotalDueLabels,
} from './documents/InvoicePdf';
export { invoiceDescriptor } from './descriptors/invoice';

// C.1.2 — second concrete document. Same self-registration pattern as the
// invoice descriptor: importing the descriptor file registers it with the
// registry, so consumers that only `import '@aibrains/pdf-renderer'` get
// `getDescriptor('RECEIPT')` working without an explicit subpath import.
import './descriptors/receipt';
export { ReceiptPdf } from './documents/ReceiptPdf';
export type { ReceiptTemplateConfig, ReceiptDocumentData } from './documents/ReceiptPdf';
export { receiptDescriptor } from './descriptors/receipt';

// Statement of account. Registers under the reserved `'FEE_STATEMENT'` docType
// — the document that carries a previous balance. Arrears belong here, never on
// an invoice: EdForge bills open-item, so re-charging them would debit the same
// money twice. Same self-registration pattern as invoice + receipt.
import './descriptors/statement';
export { StatementPdf } from './documents/StatementPdf';
export type {
  StatementTemplateConfig,
  StatementDocumentData,
  StatementLineItem,
  StatementBreakdown,
} from './documents/StatementPdf';
export { statementDescriptor } from './descriptors/statement';

// Sprint H.1 — pdf-lib-based helper for concatenating rendered PDF buffers
// into a single merged output. Consumed by the finance bulk-invoice-pdf-export
// and bulk-receipt-pdf-export workers when the operator picks
// `outputFormat: 'merged_pdf'`.
export { mergePdfBuffers } from './merge-pdfs';
export type { MergePdfBuffersOptions } from './merge-pdfs';

// ACAD-3.B05 — a classroom's class list on the school letterhead. Rendered
// directly by the academics service (no stored template of its own).
export { ClassListPdf, renderClassListPdf } from './documents/ClassListPdf';
export type { ClassListTemplateConfig, ClassListDocumentData, ClassListRow } from './documents/ClassListPdf';
export { CertificatePdf, renderCertificatePdf } from './documents/CertificatePdf';
export type { CertificateDocumentData, CertificateKind } from './documents/CertificatePdf';
export { GradeSheetPdf, TranscriptPdf, renderGradeSheetPdf, renderTranscriptPdf } from './documents/GradeSheetPdf';
export type { GradeSheetDocumentData, GradeSheetFormat, GradeSheetStudent, GradeSheetSubject, GradeSheetSubjectPart, GradeSheetTerm, TranscriptDocumentData } from './documents/GradeSheetPdf';
export { IdCardPdf, renderIdCardPdf, CARD_WIDTH_PT, CARD_HEIGHT_PT, CARDS_PER_SHEET } from './documents/IdCardPdf';
export type { IdCardData, IdCardDocumentData } from './documents/IdCardPdf';
export { AdmitCardPdf, renderAdmitCardPdf, ADMIT_CARD_PAPERS_PER_HALF_PAGE } from './documents/AdmitCardPdf';
export type { AdmitCardData, AdmitCardDocumentData, AdmitCardPaper } from './documents/AdmitCardPdf';
export { SeatPlanPdf, renderSeatPlanPdf, roomClasses } from './documents/SeatPlanPdf';
export type { SeatPlanDocumentData, SeatPlanRoom, SeatPlanSeat } from './documents/SeatPlanPdf';
export { InvigilationRosterPdf, renderInvigilationRosterPdf } from './documents/InvigilationRosterPdf';
export type { InvigilationDuty, InvigilationRosterDocumentData } from './documents/InvigilationRosterPdf';
export { ExamRoutinePdf, renderExamRoutinePdf } from './documents/ExamRoutinePdf';
export type { ExamRoutineDocumentData, ExamRoutineRow } from './documents/ExamRoutinePdf';
export { CreditNotePdf, renderCreditNotePdf } from './documents/CreditNotePdf';
export type { CreditNoteDocumentData } from './documents/CreditNotePdf';
export { DaySheetPdf, renderDaySheetPdf } from './documents/DaySheetPdf';
export type { DaySheetDocumentData, DaySheetPayment } from './documents/DaySheetPdf';
