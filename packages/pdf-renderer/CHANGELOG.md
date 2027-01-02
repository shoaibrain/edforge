# Changelog — `@aibrains/pdf-renderer`

Format follows [Keep a Changelog](https://keepachangelog.com/). History before
0.12.0 lives in git log.

## [Unreleased]

### Changed
- A voided invoice prints "VOIDED" in English, the word the app and the receipt use, not "CANCELLED". Credit notes still say "CANCELLED", as the app does.
- On an English paper a Gregorian-only date prints written out ("Jan 10, 2027"), not as 2027-01-10. Nepali-labelled papers and the Bikram Sambat and dual modes are unchanged.

### Added
- Invoices, receipts and credit notes have a new layout: the school and the paper's name at the top, who it is for, one large figure with its state, and, when `data.check` is given, a square code, a typed code and a line barcode at the foot of every page.
- A statement names the student by student ID instead of the internal account id. A receipt prints a transaction ID only for a gateway or cheque reference. A date outside the Bikram Sambat tables prints as Gregorian instead of failing the paper.
- `CreditNotePdf` (what was given, why, which bills it came off, what is unused) and `DaySheetPdf` (a day's payments, totals by method, the drawer count and two signatures). Served by `GET finance/schools/{schoolId}/credit-notes/{id}/pdf` and `.../payments/day-sheet?day=YYYY-MM-DD`, finance staff only. The receipt and day sheet say "Received by", as the screens do.
- Invoices print the school's student number (`studentNumber`), the school's PAN and VAT numbers, and how to pay. Receipts print the balance after the payment (`balanceAfter`).
- Every page after the first of an invoice, receipt, statement, class list, grade sheet or transcript names the school, the document and "Page N of M".
- Templates with Bikram Sambat dates show the B.S. academic year beside an `AD-AD` year name on invoices and receipts.

### Changed
- Receipts set their facts in two columns and fold the payment details into them, so an ordinary receipt is one page. Narrow pages stack them.

### Fixed
- ID cards with a long school name, staff designation or department no longer print one line over another; the photo box gives up the height instead.
- Grade sheet parent names and invigilation roster columns keep a gap from the next column.
- `<InvoicePdf>`, `<ReceiptPdf>` and `<StatementPdf>`: with `currencyDisplay: 'iso-code'` or `'name'` (the default) no currency printed anywhere. Totals, the total-due block and the tax figures now carry the ISO code (`NPR 4,100.00`). Table rows stay bare.
- The square check code prints large enough for a phone camera (about 0.35 mm a square or more) with a full quiet border, on ID cards, admit cards and the foot of money papers.
- Printed papers say "Grade", not "Class", for a student's year, and ID cards and admit cards no longer print a roll number.
- The admit card is titled "Testing ticket", and the line and signature formerly labelled "Class Teacher" read "Homeroom teacher". A title or signatory a school has set in its own words is kept. "Class list" keeps its title.
- A certificate, grade sheet or transcript from a school with no signatory on file still has a principal's line to sign, and a transcript no longer calls itself a grade-sheet.
- Nepali words ending in ई or ऐ lost their last glyph or two on every paper (राई printed as राइ). The build fixes the fault in `@react-pdf/textkit` (`scripts/patch-text-layout.js`); an install from npm does not carry the fix, which only the renderer's own build and the service bundles apply.
- An ordinary invoice fits one page: the invoice and student facts sit in two columns, and a signature image no longer leaves a blank gap above the line. On a longer one the last fee line, totals and signature move to the next page together. While nothing is paid on an invoice with a balance brought forward, it no longer repeats the grand total as "Paid", "Due" and "This invoice".
- Nepali ID cards, exam cards, seat plans, invigilation rosters and the invoice, receipt and statement signature captions print the school's Nepali name when the school has given one.
- Page breaks: invoice and receipt closing blocks (notes, thank-you, signature) move together; certificate, grade sheet and transcript signatures and check code stay with the statement; grade sheet and transcript later pages name the student, serial and page; the invigilation roster heading no longer repeats over the duty counts, and a sitting stays under its date and time.

## [0.15.0] — prepared 2026-12-18 (publish is an owner action)

### Added
- New school-branded documents: `CertificatePdf`, `GradeSheetPdf` and `TranscriptPdf`, `IdCardPdf`, `AdmitCardPdf`, `SeatPlanPdf` and `InvigilationRosterPdf`, each with its `render*Pdf` function and data types, plus Nepali strings for them.
- Grade-sheet parts print the marks the card holds.

### Changed
- `BrandedHeader` and `Page`: the school name, tagline and address use one mixed-script font stack instead of picking a font per string, so Nepali and Latin text can sit on one line. The layout of existing documents can shift slightly; no props changed.


## [0.14.0] — prepared 2026-12-08 (publish is an owner action)

### Fixed (R4B-10)
- `<InvoicePdf>`, `<ReceiptPdf>` and `<StatementPdf>` headers fall back to `branding.primaryColor` when the template carries no `brandingOverrides.primaryColor`, matching `<ClassListPdf>`; with neither set the header keeps `DEFAULT_COLORS.primary`. `accentColor` is unchanged.

## [0.13.0] — prepared 2026-11-20 (publish is an owner action)

Publish **after** `@aibrains/shared-types@0.111.0`; the dependency is `^0.111.0`. Consumers on `^0.12.0` must bump.

### Added (Academics Core S3, ACAD-3.B05)
- `<ClassListPdf>` and `renderClassListPdf(props)` with `ClassListTemplateConfig` (`columns.studentId`, `columns.grade`) and `ClassListDocumentData`: a classroom's numbered class list on the BrandedHeader/BrandedFooter chrome, the printed date in B.S. with A.D. beneath in dual mode, column headings repeated on every page.
- `classList` i18n namespace (en, ne).

## [0.12.11] — prepared 2026-11-17 (publish is an owner action)

Publish **after** `@aibrains/shared-types@0.105.0`; the dependency moves to `^0.105.0`. No code change
(Platform Core S11, CORE-11.B00 adds schemas only).

## [0.12.10] — prepared 2026-11-17 (publish is an owner action)

Publish **after** `@aibrains/shared-types@0.104.0`; the dependency moves to `^0.104.0`. No code change
(Platform Core S10, CORE-10.B00 adds schemas only).

## [0.12.9] — prepared 2026-11-17 (publish is an owner action)

Publish **after** `@aibrains/shared-types@0.103.0`; the dependency moves to `^0.103.0`. No code change
(Platform Core S8, CORE-8.B00 adds schemas only).

## [0.12.8] — prepared 2026-11-17 (publish is an owner action)

Publish **after** `@aibrains/shared-types@0.102.0`; the dependency moves to `^0.102.0`. No code change
(Platform Core S7, CORE-7.B00 adds schemas only).

## [0.12.7] — prepared 2026-11-17 (publish is an owner action)

Publish **after** `@aibrains/shared-types@0.101.0`; the dependency moves to `^0.101.0`. No code change
(Platform Core S6, CORE-6.B00 adds schemas only).

## [0.12.6] — prepared 2026-11-17 (publish is an owner action)

Publish **after** `@aibrains/shared-types@0.100.0`; the dependency moves to `^0.100.0`. No code change
(Platform Core S5, CORE-5.B02 adds schemas only).

## [0.12.5] — prepared 2026-11-17 (publish is an owner action)

Publish **after** `@aibrains/shared-types@0.99.0`; the dependency moves to `^0.99.0`. No code change
(Platform Core S4, CORE-4.B00 adds schemas only).

## [0.12.4] — prepared 2026-11-17 (publish is an owner action)

Publish **after** `@aibrains/shared-types@0.98.0`; the dependency moves to `^0.98.0`. No code change
(Platform Core S2, CORE-2.B00 adds schemas only).

## [0.12.3] — prepared 2026-11-15 (publish is an owner action)

Publish **after** `@aibrains/shared-types@0.97.0`; the dependency moves to `^0.97.0`. Carries the
paginated `StatementPdf` (Sprint 11 Phase 3) listed below.

### Fixed
- `StatementPdf` renders in time linear in its lines (Sprint 11 Phase 3). It
  used to lay out the ledger as one flow, which react-pdf paginates by laying
  out the whole remainder again at every page break: 587 lines took about
  16 s locally and timed out behind the 29 s gateway on the 1-vCPU finance
  function. The rows are now planned into one `<Page>` per page up front, so
  587 lines take about 4 s (about 7 ms a line, 1,500 lines about 11 s). The
  letterhead, title and metadata stay on the first page, the column header
  repeats on every page, and the totals, notices and signature stay on the
  last page with at least one line above them. An estimate that runs low
  spills a page onto one extra page; no line is lost.
  `InvoicePdf` and `ReceiptPdf` keep the single flow: their line lists stay
  within a page or two, where the flow costs under a second.

## [0.12.2] — prepared 2026-11-15 (publish is an owner action)

Publish **after** `@aibrains/shared-types@0.96.0`: the dependency moves to
`^0.96.0` so consumers keep a single shared-types copy. No rendering changes.

## [0.12.1] — prepared 2026-11-15 (publish is an owner action)

Publish **after** `@aibrains/shared-types@0.95.0`: the dependency moves to
`^0.95.0` so consumers on 0.95.0 do not pull a second shared-types copy. No
rendering changes.

## [0.12.0] — prepared 2026-11-14 (publish is an owner action)

Publish **after** `@aibrains/shared-types@0.94.0`: the dependency is now `^0.94.0`.
It was `^0.65.0`, which pulled a second, older shared-types copy into every
consumer. The two functions the renderer uses (`formatCurrency`,
`gregorianToBs`) are unchanged between them.

### Fixed
- `ReceiptPdf`, `InvoicePdf` and `StatementPdf` no longer throw when a saved
  template has no `labelLanguages`; they fall back to `DEFAULT_LABEL_LANGUAGES`
  (`['en']`) via `resolveLabelLanguages` (Sprint 11 Phase 0, #881/#883).

### Added
- `<StatementPdf>` breakdown rows (FIN-8.2): `StatementDocumentData.breakdown`
  (exported type `StatementBreakdown`) prints charges raised, adjustments and
  write-offs above "Charges this period (net)", and payments received, voided
  payments and refunds above "Payments this period (net)". An optional
  `creditAdjustments` prints as "Previous-dues reduction (credit)". Detail
  lines that are zero are hidden; the gross lines always print.
- `StatementDocumentData.statementDate` (FIN-8.4): printed as the Statement
  Date, falling back to the UTC day of `generatedAt`.
- `StatementLineItem.effectiveDate` (FIN-8.4): a line whose effective date
  differs from its posting date shows "Amount as of <date>".

### Changed
- Statement wording, EN and NE (FIN-8.3, D-11):
  - "Balance brought forward" replaces "Previous balance (carry-forward)".
  - "Previous dues not yet paid" replaces "Carried forward from prior records".
  - A negative closing balance prints as "Credit" with its absolute amount.
- Unreleased since 0.11.0: mixed Nepali and English text prints in its own
  fonts; the invoice PDF shows credits and adjustments.
