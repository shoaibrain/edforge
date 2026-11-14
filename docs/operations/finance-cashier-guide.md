# Finance cashier guide: when EdForge says no

> **Status: draft, awaiting owner review (FIN-9.11).** The wording below is the
> English text the finance screens show today. Where a screen has no message
> of its own, it is the server's text.

Since the finance hardening sprints, EdForge refuses some actions it used to
allow. Each refusal protects a family's balance or the school's books. Nothing
is saved when you see one of these messages, so you can safely try again
once you have done what the "Do instead" column says.

The code in brackets is what support needs if you report it, for example
`[INVOICE_HAS_PAYMENTS]`.

Contents:

- [Creating and issuing invoices](#creating-and-issuing-invoices)
- [Recording payments](#recording-payments)
- [Cancelling, writing off and lowering a charge](#cancelling-writing-off-and-lowering-a-charge)
- [Credit notes](#credit-notes)
- [Previous balance (opening balance)](#previous-balance-opening-balance)
- [Lists, reports and large changes](#lists-reports-and-large-changes)
- [Access and connections](#access-and-connections)
- [Who can approve](#who-can-approve)
- [Appendix: pending Sprint 7 (refund approvals)](#appendix-pending-sprint-7-refund-approvals)

## Creating and issuing invoices

| You see | Why | Do instead |
|---|---|---|
| "The discount is more than the fee it is on. Lower it to at most the fee." `[DISCOUNT_EXCEEDS_LINE]` | A discount cannot make a fee line negative. | Enter a discount no larger than that line's fee. To waive a fee entirely, leave the fee off the invoice. |
| "This invoice would total less than zero. Lower the discount so no line or total goes below zero." `[INVOICE_TOTAL_NEGATIVE]` | Discounts together exceed the fees. | Lower the manual discount. A rule or sibling discount is added to yours and capped at the fee. |
| "Choose the billing period: a monthly or quarterly fee is billed for a period." `[BILLING_PERIOD_REQUIRED]` | Without a period, the same month could be billed twice. | Pick the month or term the invoice is for. |
| "This billing period does not name a month or term, so the fee cannot be priced for a student who joined mid-year. Choose a month or term." `[BILLING_PERIOD_NOT_MAPPED]` | A mid-year joiner pays only from the month they joined; EdForge needs to know which month the invoice is for. | Choose a period that names a month or term (for example "Shrawan 2082"), not a free label. |
| "This period is before the student joined, so the fee cannot be billed for it." `[BILLED_BEFORE_JOINING]` | The student was not at the school then. | Bill from the student's joining month onward. If the joining date is wrong, ask the academics office to correct the enrollment. |
| "The student's joining date is outside this academic year, so the fee cannot be priced. Check the enrollment." `[JOIN_DATE_OUTSIDE_YEAR]` | The enrollment and the fee's year disagree. | Ask the academics office to check the student's enrollment for this year, or bill under the fee for the correct year. |
| "The student's enrollment could not be checked just now. Try again in a moment." `[PRO_RATE_LOOKUP_UNAVAILABLE]` | EdForge would not guess the joining date and bill the full fee. | Wait a minute and try again. If it keeps happening, report it. |
| "That fee is not set up to be billed (it is inactive, or for another school or year). Check the fee structure and try again." `[FEE_STRUCTURE_NOT_BILLABLE]` | The fee was switched off, replaced by a newer version, deleted, or belongs to another year. | Choose the current fee for this year. Ask an administrator to activate or create it if it is missing. |
| "This kind of discount rule is not applied when invoices are generated yet, so it cannot be saved." `[DISCOUNT_RULE_TYPE_NOT_SUPPORTED]` | Saving it would look like a discount that never applies. | Use a supported rule (for example a sibling discount), or give the discount manually on the invoice. |
| "Another invoice took this number at the same moment. Try again; a new number is issued." `[DUPLICATE_INVOICE_NUMBER]` | Two invoices cannot share a number at one school. | Try again. Nothing was saved, and the retry gets the next number. |

## Recording payments

| You see | Why | Do instead |
|---|---|---|
| "The payment date … is after the school's today (…)." `[PAYMENT_DATE_IN_FUTURE]` | A payment cannot be dated in the future. It would also sort wrongly on receipts and reports. | Enter the date the money was actually received: today or earlier. |
| "The paid date is before the student's previous balance was carried in (its as-of date). Pick a later date, or change the previous balance's as-of date." `[PAYMENT_PAID_DATE_BEFORE_OPENING_AS_OF]` | A payment cannot pre-date the previous balance it pays. | Use a date on or after the as-of date. If the as-of date is wrong, correct it first (see [Previous balance](#previous-balance-opening-balance)). |
| "This request was already sent with different details, so it was not repeated. Close the form, check the record, and start again." `[IDEMPOTENCY_KEY_REUSED]` | The form was sent twice with changed details, for example after editing the amount during a slow connection. EdForge kept the first and refused the second, so the family is not charged twice. | Close the form. Open the student's payments and check whether the first payment was recorded. Record a new payment only if it was not. |
| "This was already saved, but the answer was lost on the way back. Open the record instead of sending it again." `[IDEMPOTENCY_REQUEST_COMMITTED]` | The payment was saved; only the confirmation was lost. | Do not record it again. Open the student's payments: the payment and its receipt are there. |
| "The request was missing its safety key, so nothing was saved. Reload the page and try again." `[IDEMPOTENCY_KEY_REQUIRED]` | The page was out of date. | Reload the page and record the payment again. |
| "This request already recorded payment …, which has since been voided. Send a new idempotency key to record the payment again." `[PAYMENT_IDEMPOTENCY_KEY_VOIDED]` | You are retrying a payment that was recorded and then voided. Repeating the old request would not bring it back. | Close the form and open a new payment form. That starts a new request. |

## Cancelling, writing off and lowering a charge

| You see | Why | Do instead |
|---|---|---|
| "This invoice holds payments. Void or refund its payments first, then cancel it." `[INVOICE_HAS_PAYMENTS]` | Cancelling would leave the family's money attached to a cancelled bill. | Void the payment if it was recorded by mistake, or refund it if the money goes back. Then cancel. To lower an invoice that is partly paid, use **Adjust charge** instead. |
| "Give a reason to cancel or write off this invoice." `[STATUS_CHANGE_REASON_REQUIRED]` | Every cancel and write-off is recorded with its reason in the audit trail. | Type a short reason, for example "duplicate invoice" or "fee waived by Principal". |
| "Writing off an invoice needs the school's Principal or a tenant administrator." (and the other "… needs the school's Principal …" messages) `[APPROVER_REQUIRED]` | Anything that lowers what a family owes needs an approver. That covers a write-off, cancelling an overdue invoice, adjusting a charge, a refund that lowers the charge, creating a credit note, and voiding or refunding a payment on a written-off invoice. | Ask the Principal (or a tenant administrator) to do it. See [Who can approve](#who-can-approve). |
| "Lowering charges is not turned on for this school yet." `[CHARGE_ADJUSTMENTS_DISABLED]` | Charge adjustments are being switched on school by school. | Until they are, ask the Principal to cancel the invoice and issue it again at the right amount. That works only while it holds no payments. |
| "This invoice can no longer be adjusted. Only an issued, part-paid or overdue invoice can." `[INVOICE_NOT_ADJUSTABLE]` | A draft has nothing to adjust yet. A paid, cancelled or written-off invoice is closed. | For a draft, edit the draft. For a paid invoice where the family overpaid, refund the difference. |
| "That is more than is still due on the invoice. Enter a smaller amount." `[ADJUSTMENT_EXCEEDS_AMOUNT_DUE]` | A charge cannot be lowered below what has been paid. | Lower it by at most the amount still due. To return money already paid, refund it. |
| "Only a payment made against a single invoice can be refunded with its charge lowered. Refund it without lowering the charge." `[REFUND_ADJUSTMENT_SINGLE_INVOICE_ONLY]` | A family payment spread over several invoices cannot say which charge to lower. | Refund without lowering the charge. Then ask the Principal to adjust the charge on the one invoice that should go down. |
| "Invoice … is posted but its billing account is missing; nothing was changed" `[ACCOUNT_MISSING_FOR_POSTED_INVOICE]` | The invoice is in the books but the student's account cannot be found, so the cancel cannot take it off the balance. | Do not retry. Report it to support with the invoice number. |

## Credit notes

| You see | Why | Do instead |
|---|---|---|
| "This credit note is no longer active, so it cannot be applied." `[CREDIT_NOTE_NOT_ACTIVE]` | It has been used up or cancelled. | Check the student's credit notes for another active one, or ask the Principal to create one. |
| "That is more than the credit note has left." `[CREDIT_NOTE_BALANCE_EXCEEDED]` | Only the remaining credit can be applied. | Apply at most the credit note's remaining amount. |
| "A credit note applies only to its own student's invoices." `[CREDIT_NOTE_STUDENT_MISMATCH]` | A sibling's credit note cannot pay another child's invoice. | Apply it to an invoice of the student it was issued for. |
| "The credit note is in a different currency from the invoice." `[CREDIT_NOTE_CURRENCY_MISMATCH]` | Amounts in different currencies cannot be netted. | Report it. This should not happen in one school. |
| "This credit note is not in effect yet." `[CREDIT_NOTE_NOT_EFFECTIVE]` / "This credit note has expired." `[CREDIT_NOTE_EXPIRED]` | Credit notes have a start and an end date, in the school's time zone. | Apply it on or after its start date. For an expired one, ask the Principal. |
| "This kind of credit note cannot be applied to an invoice." `[CREDIT_NOTE_TYPE_NOT_APPLICABLE]` | Only scholarship, grant and fee-waiver credit notes are applied to invoices today. | Ask the Principal how this credit should be given. |
| "Credit note … not found" `[CREDIT_NOTE_NOT_FOUND]` | It was removed, or belongs to another school. | Reload the student's page and choose again. |

## Previous balance (opening balance)

| You see | Why | Do instead |
|---|---|---|
| "The previous balance cannot go below …, the amount already collected against it. Void or refund those payments first." `[OPENING_BALANCE_BELOW_SETTLED]` | The family has already paid part of the previous balance. Lowering it below that would leave the payment paying nothing. | Set it to at least the collected amount. If a payment against it was a mistake, void it first. |
| "This account already has invoices or payments in EdForge. Check that the previous balance does not include any of them, then confirm and add a note." `[OPENING_BALANCE_HAS_HISTORY]` | A previous balance is for dues from before EdForge. Entering one now risks counting an EdForge invoice twice. | Check that the amount covers only dues from before EdForge. Then tick the confirmation and add a note saying where the figure came from. |
| "A note is required to set the previous balance on an account with EdForge history." `[OPENING_BALANCE_NOTE_REQUIRED]` | As above. The note is kept with the change. | Add the note, for example "carried in from the old ledger, Shrawan 2082". |

## Lists, reports and large changes

| You see | Why | Do instead |
|---|---|---|
| "The list could not continue from where it was. Reload it from the start." `[INVALID_CURSOR]` | The "load more" position belonged to an older or different list. | Reload the list. |
| "This change touches too many records to make in one step. Contact support." `[TRANSACTION_TOO_LARGE]` | For example, voiding a family payment that covers a very large number of invoices. | Do not retry. Report it with the receipt number. |
| "'from' (…) must be on or before 'to' (…)." / "'from' must be an ISO date (YYYY-MM-DD) …" `[PAYMENTS_SUMMARY_INVALID_PERIOD]` (Sprint 8, in review) | The payments summary's date range is the wrong way round or not a date. | Choose a start date on or before the end date. |

## Access and connections

These came with the access hardening (Sprint 1). They are listed here because
cashiers meet them too.

| You see | Why | Do instead |
|---|---|---|
| "This needs a finance staff role (Principal, Vice Principal or Accountant) at this school" `[FINANCE_STAFF_REQUIRED]` | Your role at this school does not include finance. | Ask the school's administrator to give you the Accountant role at this school, or switch to the school where you have it. |
| "This student is not enrolled at this school." `[STUDENT_NOT_IN_SCHOOL]` | A school can bill only its own students. | Check that the right school is selected. If the student moved, bill them at their current school. |
| "Your access could not be checked just now. Try again in a moment." `[IDENTITY_UNAVAILABLE]` | EdForge could not confirm the student or your access, and did not guess. | Wait a minute and try again. |

## Who can approve

A **Principal** at the school, or a **tenant administrator**, can:
- write off an invoice;
- cancel an overdue invoice;
- adjust (lower) a charge;
- refund with the charge lowered;
- create a credit note;
- void or refund a payment on a written-off invoice.

A Vice Principal or an Accountant cannot. Ask the Principal to do it from their
own login: the audit trail records who approved each change.

## Appendix: pending Sprint 7 (refund approvals)

> **Not deployed.** Sprint 7 is parked. These refusals do not appear today.
> The codes and wording may change before release, and this appendix will be
> rewritten then.

Sprint 7 proposes that refunds above a school's threshold go through a refund
request that someone other than the requester approves. The planned refusals:

| Code | Planned meaning | Planned "do instead" |
|---|---|---|
| `SELF_APPROVAL` | The person who asked for a refund tried to approve it. | Another approver approves it. |
| `REFUND_APPROVAL_REQUIRED` | The refund is above the school's threshold and was not made from an approved request. | Create a refund request and have it approved, then refund from it. |
| `REFUND_APPROVAL_POLICY_UNAVAILABLE` | The school's threshold could not be read. | Try again shortly. |
| `REFUND_REQUEST_NOT_FOUND` | The refund request does not exist. | Reload and choose the request again. |
| `REFUND_REQUEST_NOT_APPROVED` | The request is not approved yet. | Wait for approval. |
| `REFUND_REQUEST_APPROVER_MISSING` | The approved request does not record who approved it. | Ask the approver to approve it again. |
| `REFUND_REQUEST_PAYMENT_MISMATCH` | The refund is for a different payment than the request. | Refund the payment the request names. |
| `REFUND_REQUEST_AMOUNT_EXCEEDED` | The refund is more than the request approved. | Refund at most the approved amount, or raise a new request. |
| `REFUND_REQUEST_ALREADY_REFUNDED` | The money was already returned by a refund made without the request. | Complete the request instead of refunding again. |
