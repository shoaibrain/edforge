# Changelog — `@aibrains/pdf-renderer`

Format follows [Keep a Changelog](https://keepachangelog.com/). History before
0.12.0 lives in git log.

## [Unreleased]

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
