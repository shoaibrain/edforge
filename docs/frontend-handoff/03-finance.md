# 3. Finance: backend features live in production

These are the features merged and deployed since 2026-11-10.
- **Abbreviations:** `FIN` = `server/application/microservices/finance/src`; `ST` = `packages/shared-types/src/schemas/finance`.
- **Error codes:** `FIN/common/errors/finance-errors.ts`.
- **Routes:** all 79 non-internal finance routes are in `server/lib/tenant-api-prod.json`.

**Not available:** Finance Sprint 7 (refund-approval controls, PRs #833–#853) is **parked and not deployed**. The older refund-request routes exist (`FIN/refunds/refunds.controller.ts`), but they lack the Sprint 7 controls. Don't build on them yet.

## Switches (`server/service-info.txt`)

| Switch | Value | Effect when off |
|---|---|---|
| `FINANCE_COUNTER_DISCOUNTS_ENABLED` | true | 404 `COUNTER_DISCOUNTS_DISABLED` |
| `FINANCE_CHARGE_ADJUSTMENTS_ENABLED` | true | 404 `CHARGE_ADJUSTMENTS_DISABLED` on adjustments, `price_reduced` refunds and credit notes |
| `BILLING_AGREEMENTS_ENABLED` | true | Every agreements route returns 404 |
| `JOBS_TRANSPORT` | sqs | — (async jobs run on the worker) |
| `BULK_SYNC_THRESHOLD` | 25 (the default) | — (bulk generate for more than 25 students runs async) |
| `DISABLE_PAYMENT_SWEEP`, `DISABLE_RECURRING_BILLING`, `DISABLE_OVERDUE_DETECTION`, `DISABLE_BILLING_RECONCILIATION` | true | These scheduled jobs are off |

## Shared rules

- **Concession approver:** a Principal at the school, or a TenantAdmin. Anyone else gets 403 `APPROVER_REQUIRED`, with `params.action`.
- **Agreement activation** is TenantAdmin only: 403 `AGREEMENT_ACTIVATION_TENANT_ADMIN_ONLY`.
- **`FinanceStaffGuard`:** TenantAdmin, or a finance-staff role at the school. Anyone else gets 403 `FINANCE_STAFF_REQUIRED`.
- **Idempotent routes** need an `Idempotency-Key` header, or they return 400 `IDEMPOTENCY_KEY_REQUIRED`.

## 1. Counter discount at payment (#1520, #1484)

`POST /finance/schools/:schoolId/payments/manual`. The permission is `billing:create` plus staff, and a concession approver when the body carries discounts.

**Request**
- `discounts[]`: 1–50 entries of `{lineItemId, amount}`.
- `discountReason`: 3–200 characters, required with `discounts`.
- Put both on a single-invoice body, or on each `applications[]` entry.
- An entry may pay `amount: 0` only when it carries discounts.
- `idempotencyKey` is required with any discount.

**Maths: discounts are before tax**
- The cap per line is `round2(amount × quantity) − discount`.
- Tax is recomputed on what is left of the line.
- `reduction` is what came off the invoice total, tax included. On a taxed line it is more than `amount`.
- Only fee-structure lines qualify: no custom lines, and no agreement lines.
- When a discount clears an invoice, send it as an `applications` entry with `amount: 0`.

**Response:** `payment.discounts[] = {invoiceId, studentId?, lineItemId, description, amount, reduction, reason}`.
- The receipt JSON and PDF list the discounts.
- Each receipt line has `discount`.

**Ledger and audit:** the ledger gets a `discount` row, and the audit gets `invoice.discounted_at_payment`.

**Void and refund**
- Voiding the payment takes the discount back off a live invoice.
- A refund returns money only.

**Errors**
- `COUNTER_DISCOUNTS_DISABLED`
- `DISCOUNT_LINE_NOT_FOUND`
- `DISCOUNT_LINE_NOT_ELIGIBLE`
- `DISCOUNT_EXCEEDS_LINE` (carries `params.max`)
- `DISCOUNT_EXCEEDS_AMOUNT_DUE`
- `INVOICE_NOT_DISCOUNTABLE`
- `APPROVER_REQUIRED`
- `IDEMPOTENCY_KEY_REUSED`
- `CONCURRENT_UPDATE`

**Types (0.105.1):** `counterDiscountInputSchema`, `paymentDiscountSchema`, `manualPaymentInvoiceApplicationInputSchema`.

**Frontend:** in progress on edforge-saas-frontend#585; the brief is on that PR.

## 2. Server-side search and filters

**`GET /finance/schools/:s/invoices`** (`billing:view`)
- Filters: `status`, `studentId`, `academicYear`, `gradeLevel`, `billingSource=agreement|standard`, `invoiceNumber` (a prefix), `agreementChainId`, `limit`, `cursor`.
- `search`: text starting with `INV…` is an invoice-number prefix. Anything else is a student name or number. Text under 2 characters is ignored.
- Sending `studentId` together with `invoiceNumber` is refused.
- Family callers see only their linked students.

**`GET /finance/schools/:s/payments`** (staff)
- `search`: `RCP…` is a receipt number, `INV…` an invoice number, anything else a student.
- Also filters on `status`, `gateway` and `gradeLevel`.

**`GET …/student-accounts`**
- `search`, which replaces `searchTerm`.
- Also takes `hasOutstandingBalance=true` and `studentId`.

**`GET …/agreements?search=`**

**Receipts:** voided and refunded payments now return receipt JSON and PDF. `RECEIPT_NOT_AVAILABLE` is only for payments that never completed.

**Errors:** a malformed cursor returns 400 `INVALID_CURSOR`.

## 3. Invoice preview, billable fees, agreement-aware bulk preview

| Endpoint | Permission | Notes |
|---|---|---|
| `POST /finance/schools/:s/invoices/preview` | `billing:create` + staff; `billing:manage` if `overrideAgreement` | Same body as generate. Returns `{lines, subtotal, discountTotal, taxTotal, total, balanceBroughtForward?, blockers[], notices?}`. Blocker codes: `DUPLICATE_PERIOD`, `DUPLICATE_ONE_TIME`, `AGREEMENT_ACTIVE`, `NOT_APPLICABLE`, `DISCOUNT_EXCEEDS_LINE`, `FEE_PRICED_BY_AGREEMENT`. |
| `GET /finance/schools/:s/students/:studentId/billable-fees` | `billing:create` | `{gradeLevel, enrollmentType, fees[]}`. Each fee carries `applies`, `notApplicableReason`, `billed`, `autoAppliedAtEnrollment` and `agreementCovered`. |
| `GET /finance/schools/:s/invoices/bulk-preview` | `billing:view` + staff | Query below. Returns counts, `agreementBlockedCount`, `noApplicableFeesCount`, `duplicates[]`, `students[]` and `totals`. Each student has `billingSource` (`standard`, `agreement` or `mixed`) and `status` (`billable`, `duplicate`, `agreement_blocked`, `no_applicable_fees`, `zero_total` or `unavailable`). |

**Bulk-preview query parameters**
- `selectionMode`
- `studentIds` and `gradeLevels`, comma-separated
- `feeStructureIds`
- `billingPeriod`
- `academicYear`
- `customLineItems`: URL-encoded JSON, at most 10
- `skipZeroTotal`
- `detail=lines`: at most 500 students

Types are in `ST/billing-resolution.schema.ts`.

## 4. Async jobs: bulk generate and PDF exports

**`POST …/invoices/bulk-generate`** (`billing:create` + staff, `Idempotency-Key` header)
- **Async:** more than 25 students, or `?async=true`, returns 202 `{jobId, status:'queued', requested}`.
- **Sync:** otherwise it returns `{generated, skipped, errors[], invoiceIds, skippedStudents[]}`.
- Skip reasons:
  - `duplicate`
  - `zero_total`
  - `agreement_blocked`
  - `no_applicable_fees`
  - `student_not_in_school`

**`POST …/invoices/bulk-pdf-export` and `POST …/payments/bulk-pdf-export`** (`billing:view` + staff, idempotent)
- Body: `{invoiceIds | paymentIds, format: zip|merged_pdf}`.
- Caps: 2000 for zip, 1000 for merged PDF.
- Returns 202 `{jobId}`.
- 409 `ACTIVE_EXPORT_ALREADY_RUNNING` (with `runningJobId`): only one export runs at a time per school.
- 413 `PAYLOAD_TOO_LARGE`.

**`GET /finance/jobs/:jobId`** (polling)
- `status` is `queued`, `running`, `succeeded` or `failed`.
- The response also carries `requested`, `succeeded`, `failed`, `errors[]` and `outputFormat`.
- A succeeded generate job lists the drafts it created and the students it skipped.
- A missing, denied or cross-school job all return the same 404.

**Other bulk routes**
- `POST …/invoices/bulk-issue` (`billing:edit`).
- `POST …/invoices/bulk-cancel-drafts` (`billing:edit`). `dryRun` defaults to true.

**The frontend polls the wrong path.** `packages/finance-services/src/services/async-bulk-jobs.service.ts` polls `GET /finance/schools/:s/:domain/jobs/:id`, and calls four bulk-send and bulk-adjust routes that don't exist:
- `payments/bulk-send-receipt`
- `invoices/bulk-send-reminder`
- `student-accounts/bulk-send-statement`
- `student-accounts/bulk-adjust`

The backend's poll path is `/finance/jobs/:id`. Of the drawers that use these routes, only `BulkSendInvoiceReminderDrawer` is mounted (on invoice detail). **Hide it, or fix it.**

## 5. Family agreements (FIN-AG)

Every route needs `billing:manage`, except the student summary. The `BILLING_AGREEMENTS_ENABLED` switch applies to all of them.

| Endpoint | Notes |
|---|---|
| `POST /finance/schools/:s/agreements` | Body: `familyId?, title, payer, studentIds, agreementType` (`fixed_total` or `per_student`), `terms, coveredFeeTypes, billingFrequency, currency, effectiveFrom, effectiveTo, notes?, acknowledgeDateWarning?` |
| `GET …/agreements` | Filters: `status, familyId, search, limit, cursor`. Returns `summary` counts. Rows carry `studentNames` and `figures` (billed, collected, outstanding, late). |
| `GET …/agreements/:id` | Detail: `students[].progress` (allocation, billed, paid, outstanding, notYetBilled, invoiceCount), `relatedInvoices[]`, `actorNames` |
| `GET …/agreements/:id/versions` | |
| `PATCH …/agreements/:id` | |
| `POST …/agreements/:id/cancel` | Body: `{version, reason?}` |
| `POST …/agreements/:id/activate` | Body: `{version, acknowledgeOpenInvoices?, acknowledgeDateWarning?}`. TenantAdmin only. |
| `GET /finance/students/:studentId/agreements?schoolId=` | |
| `GET /finance/students/:studentId/agreements/summary?schoolId=` | `billing:view` + staff. Shows only that student's share. |

**Agreement statuses:** `draft`, `active`, `expired`, `cancelled` or `superseded`.

**Invoices under an agreement**
- `GET invoices?agreementChainId=` lists an agreement's invoices.
- `POST invoices/:id/issue` takes `{overrideAgreement, overrideReason}`.
- `GET invoices/:id/provenance` returns `overrides[]`.

**Errors**
- **Not found and status:** `AGREEMENT_NOT_FOUND`, `AGREEMENT_INVALID_TRANSITION`, `AGREEMENT_ALREADY_ENDED`, `AGREEMENT_ACTIVE`, `AGREEMENT_ACTIVATION_TENANT_ADMIN_ONLY`
- **Students:** `AGREEMENT_STUDENT_NOT_ENROLLED`, `AGREEMENT_STUDENT_NOT_IN_FAMILY`
- **Dates and term:** `AGREEMENT_DATE_OUT_OF_RANGE`, `AGREEMENT_DATE_ORDER`, `AGREEMENT_TERM_TOO_LONG` (more than 400 days), `AGREEMENT_OVERLAP`
- **Date warning:** `AGREEMENT_DATE_WARNING` (409). Resubmit with `acknowledgeDateWarning`.
- **Invoices and pricing:** `CONFLICTING_OPEN_INVOICES`, `AGREEMENT_ALREADY_PRICED`, `AGREEMENT_COVERS_DRAFT`, `FEE_PRICED_BY_AGREEMENT`, `AGREEMENT_COVERS_TAXED_FEE`, `AGREEMENT_REVERSION_AFTER_BILLING`
- **Override:** `AGREEMENT_OVERRIDE_REASON_REQUIRED`
- **Limits:** `AGREEMENT_VERSION_TOO_LARGE`, `INVOICE_SCAN_LIMIT_EXCEEDED`

**Types not in the frontend's 0.97.0 pin:** `AgreementStudentProgress` and the extra `BillingAgreementListItem` fields.

## 6. Charge adjustments and price-reduced refunds

**Charge adjustment:** `POST …/invoices/:id/adjustments`
- Permission: `billing:manage` + staff + a concession approver.
- Body: `{amount, reason (1–500), idempotencyKey}`.
- The invoice carries `adjustments[]`.

**Refund:** `POST …/payments/:paymentId/refund`
- Permission: `billing:manage`.
- `mode` is `return_money` or `price_reduced`.
- `price_reduced` works on single-invoice payments only, and needs an approver.

**Cancel or write-off:** a reason is required. Without one, the response is `STATUS_CHANGE_REASON_REQUIRED`.

**Errors**
- `CHARGE_ADJUSTMENTS_DISABLED`
- `INVOICE_NOT_ADJUSTABLE`
- `ADJUSTMENT_EXCEEDS_AMOUNT_DUE`
- `REFUND_ADJUSTMENT_SINGLE_INVOICE_ONLY`
- `APPROVER_REQUIRED`
- `PAYMENT_REFUND_*`

## 7. Statements, opening balances, ledger

| Endpoint | Permission | Notes |
|---|---|---|
| `GET …/student-accounts/:accountId/statement?from&to` | `billing:view` + ownership | Response below |
| `GET …/student-accounts/:accountId/statement/pdf?from&to` | same | 422 `STATEMENT_TOO_LONG` `{lineCount, maxLines}` over 1,000 lines |
| `PUT …/student-accounts/:accountId/opening-balance` | `billing:manage` + staff, idempotent | Body: `{amount, asOf, note?, confirmExistingHistory?}` |
| `GET …/student-accounts/:accountId/ledger`, `…/summary`, `…/:accountId` | `billing:view` | |

**Statement response**
- `lines` are `{date, effectiveDate?, entryType, debit, credit, balance}`.
- Period figures: `previousBalance`, `periodCharges`, `periodPayments`, `closingBalance`.
- A breakdown: `grossCharges`, `adjustments`, `writeOffs`, `grossReceipts`, `creditAdjustments`, `voids` and `refunds`.
- The ledger now has the entry type **`discount`**. Extend the frontend union.

**Errors**
- `STATEMENT_INVALID_PERIOD`
- `STATEMENT_TOO_LONG`
- `OPENING_BALANCE_BELOW_SETTLED`
- `OPENING_BALANCE_HAS_HISTORY`
- `OPENING_BALANCE_NOTE_REQUIRED`
- `PAYMENT_PAID_DATE_BEFORE_OPENING_AS_OF`
- `PAYMENT_EXCEEDS_ALLOCATABLE`

## 8. Payment summary, dashboard, audit, payment targets, fee structures

**Payment summary:** `GET …/payments/summary?from&to` (staff)
- Returns `completed`, `partiallyRefunded{refundedAmount, netAmount}`, `refunded`, `voided`, `pending`, `failed`, `netCollected`, `totalRefunded`, `totalCount`, `truncated` and `generatedAt`.
- Error: `PAYMENTS_SUMMARY_INVALID_PERIOD`.

**Dashboard:** `GET …/dashboard/summary?from&to&academicYear&excludeDrafts`
- It carries a truncation flag.
- "Invoiced" is counted on the issue date.
- Counter discounts lower `totalInvoiced`.

**Audit**
- `GET …/audit?entityType&entityId&limit&cursor` (staff): finance audit pages.
- `GET /finance/audit/bulk-export`.

**Payment targets**
- Receipts and lists show server-resolved targets (`PaymentTarget`).
- `applications[]` takes at most 20 entries, and may include `opening_balance` entries; these need an `idempotencyKey`.
- Family open invoices: `GET …/families/:familyId/open-invoices` and `/summary`.
- Errors: `PAYMENT_APPLICATION_EXCEEDS_DUE` (409), `FAMILY_NOT_FOUND`, `FAMILY_MEMBERS_UNAVAILABLE`.

**Fee structures**
- A `PATCH …/fee-structures/:id` that changes the price creates a new version.
- Errors: 409 `FEE_STRUCTURE_NOT_CURRENT`, 409 `FEE_STRUCTURE_DUPLICATE`.
- `GET …/fee-structures/:id/versions` hides deleted versions.

## Built in the backend, no frontend caller yet

| Area | Routes |
|---|---|
| Credit notes | all 5 (`FIN/credit-notes/credit-notes.controller.ts`). The frontend has no credit-note screen. |
| Discount rules | all 5 (`FIN/discount-rules/discount-rules.controller.ts`) |
| Refund requests | all 7. **Wait:** Sprint 7 is parked. |
| Agreements | `GET /finance/students/:id/agreements` (the full list) |
| Audit | `GET /finance/audit/bulk-export` |
| Fee structures | `GET …/fee-structures/:id/overrides` |
| Invoices | `POST …/invoices/bulk-cancel-drafts` |
| Payments | `POST …/payments/:id/reconcile` |
| Student accounts | `GET …/student-accounts/:accountId` |

## Not built in the backend (the frontend stubs these)

- **Day close and drawer close:** no route exists.
- **Monthly report**
- **Send to guardians**
- **Agreement letter PDF** (#1491)
- **End an agreement** (#1493)
- **Agreement version from a later day, or saved for approval** (#1489 / #1492)
- **Families' accounts** (#1496)
- **Price change from a later month** (#1512)

See `04-frontend-coverage.md` for where each is stubbed.
