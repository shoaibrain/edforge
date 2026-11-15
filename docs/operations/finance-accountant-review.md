# Finance accountant review of rehearsal statements (FIN-10.4)

**Plan:** [production readiness plan](../finance/FINANCE_PRODUCTION_READINESS_PLAN.md), FIN-10.4. This is a
**human** task: a school accountant reconciles three statements from the term rehearsal against a
spreadsheet they build themselves, files what they find, and signs off.
**Audit:** [§13](../finance/EDFORGE_FINANCE_MODULE_AUDIT.md#13-next-engineering-steps) requires statements
checked by a school accountant against an independent spreadsheet before the module handles real
money.
**Policy:** D-11 in [finance-policy-v1](../finance/decisions/finance-policy-v1.md) (what a statement shows).

## Before the review (owner)

1. Run the term rehearsal on internal-dev after the human gate (FIN-10.1/10.2; see
   [scripts/smoke-tests/README.md](../../scripts/smoke-tests/README.md)). Use three students kept for
   rehearsals and **new** to billing: no earlier invoices, payments or previous dues. That way the
   figures below apply as they stand. Run it with `PRINCIPAL_TOKEN` set: without it the write-off is
   skipped, and student A's figures differ from the table.
2. Note the run id and the day it ran. Keep the printed summary in the private evidence directory.
3. For each of the three students, download the statement PDF for a period that covers the rehearsal
   day (`GET …/student-accounts/:accountId/statement/pdf?from=<first of month>&to=<rehearsal day>`, or
   the account page in the web app). Download it once in English and once in Nepali.
4. Give the accountant the PDFs and this document. Also give them the invoice and receipt PDFs for
   the same students, which are their source documents. Do **not** give them the statements' figures
   in any other form. Refer to the students as A, B and C, never by name or id.

## What happened to each student

The rehearsal does exactly this, in this order, all on one day. The amounts are the rehearsal's
fixed plan. If the school has discount rules that apply to these students, invoice totals differ:
take each invoice's own total from its PDF.

| Student | Step | Document | Amount (NPR) |
|---|---|---|---|
| A | Term invoice issued (Tuition 4,000 + Transport 1,200) | Invoice | 5,200.00 |
| A | Cheque, part payment | Receipt | 2,080.00 |
| A | Family payment, A's share (pays the invoice in full) | Receipt (shared with B) | 3,120.00 |
| A | The cheque bounced: payment voided | Void | 2,080.00 |
| A | Unpaid remainder written off | Write-off | 2,080.00 |
| B | Term invoice issued | Invoice | 5,200.00 |
| B | Family payment, B's share (half) | Receipt (shared with A) | 2,600.00 |
| B | Charge lowered (charge adjustment) | Adjustment | 500.00 |
| C | Term invoice issued | Invoice | 5,200.00 |
| C | Cash, paid in full | Receipt | 5,200.00 |
| C | Refund, "return money" (the charge stands, so the amount is due again) | Refund | 600.00 |
| C | Refund, "price reduced" (the charge is lowered by the amount returned) | Refund + adjustment | 400.00 |
| C | Previous dues set (as of 30 days earlier) | Previous dues | 3,000.00 |
| C | Previous dues revised down | Previous-dues revision | 1,000.00 |

The rehearsal also tries several things that must be **refused**; they leave nothing on a statement:
- an Accountant's concession;
- previous dues set without the confirmation that the account already has history.

## The spreadsheet

Build it from the invoices, receipts and the table above. Do not copy it from the statements; that
is what makes it independent. Use one workbook with two sheets.

### Sheet 1: `Transactions` (one row per event)

| Column | Content |
|---|---|
| A `Student` | A, B or C |
| B `Posted` | The day the event happened (the rehearsal day) |
| C `Effective` | Only for previous dues: their "as of" date |
| D `Event` | Invoice / Payment / Void / Refund / Adjustment / Write-off / Previous dues / Previous-dues revision |
| E `Document no.` | Invoice or receipt number from the source PDF |
| F `Charge (Dr)` | Amounts that raise what the family owes. **Signed**: a reduction of a charge is negative here |
| G `Payment (Cr)` | Money received. **Signed**: a void or refund is negative here |
| H `Category` | One of the seven below |
| I `Running balance` | `=I(prev) + F − G`, starting from 0 for a new student |
| J `Source` | Which PDF or table row the figure came from |

`Category` (the statement's breakdown), with where each event goes:

| Category | Side | Events |
|---|---|---|
| Charges raised | Dr, positive | Invoice issued; previous dues set |
| Adjustments | Dr, negative | Charge adjustment; the charge part of a price-reduced refund; previous dues revised down |
| Written off | Dr, negative | Write-off |
| Payments received | Cr, positive | Every payment (a family payment counts once per student, with that student's share) |
| Previous-dues reduction (credit) | Cr | Only for revisions made before Sprint 6; none in this rehearsal (expect 0) |
| Payments voided | Cr, negative | Void |
| Refunds | Cr, negative | Both refund modes |

A price-reduced refund is **two** rows: a refund (Cr −400) and an adjustment (Dr −400). The family's
balance does not change.

### Sheet 2: `Summary` (one block per student)

Rows, using the statement's labels. Columns: `Spreadsheet`, `Statement (EN)`, `Statement (NE)`,
`Difference = Spreadsheet − Statement (EN)`, `Match = ABS(Difference) < 0.005`.

| Row | Spreadsheet formula |
|---|---|
| Balance brought forward | 0 for a new student |
| Charges raised | `SUMIFS(F, A, student, H, "Charges raised")` |
| Adjustments | `SUMIFS(F, A, student, H, "Adjustments")` |
| Written off | `SUMIFS(F, A, student, H, "Written off")` |
| Charges this period (net) | sum of the three rows above |
| Payments received | `SUMIFS(G, A, student, H, "Payments received")` |
| Previous-dues reduction (credit) | `SUMIFS(G, A, student, H, "Previous-dues reduction (credit)")` |
| Payments voided | `SUMIFS(G, A, student, H, "Payments voided")` |
| Refunds | `SUMIFS(G, A, student, H, "Refunds")` |
| Payments this period (net) | sum of the four rows above |
| Total due (or Credit, if negative) | brought forward + charges (net) − payments (net) |
| Previous dues not yet paid | previous dues set − revisions − payments made toward previous dues (none here) |

What the spreadsheet should show for three new students, with no discount rules:

| Row | A | B | C |
|---|---|---|---|
| Balance brought forward | 0.00 | 0.00 | 0.00 |
| Charges raised | 5,200.00 | 5,200.00 | 8,200.00 |
| Adjustments | 0.00 | −500.00 | −1,400.00 |
| Written off | −2,080.00 | 0.00 | 0.00 |
| Charges this period (net) | 3,120.00 | 4,700.00 | 6,800.00 |
| Payments received | 5,200.00 | 2,600.00 | 5,200.00 |
| Previous-dues reduction (credit) | 0.00 | 0.00 | 0.00 |
| Payments voided | −2,080.00 | 0.00 | 0.00 |
| Refunds | 0.00 | 0.00 | −1,000.00 |
| Payments this period (net) | 3,120.00 | 2,600.00 | 4,200.00 |
| Total due | 0.00 | 2,100.00 | 2,600.00 |
| Previous dues not yet paid | — | — | 2,000.00 |

These are what the plan predicts, not the statements. The accountant still builds the spreadsheet
from the source documents. A difference from this table is itself a finding.

## What to compare

For each student, between the spreadsheet and the English statement, then the English and Nepali
statements:

1. **Every summary row** above, to the paisa.
2. **Every line**: date, description, charge, payment and running balance, in the order written.
   A line's "Amount as of" date appears only on previous dues.
3. **Closing:** "Total due", or "Credit" if the balance is negative. It equals the last line's running
   balance.
4. **Identities on the statement itself:** charges (net) = raised + adjustments + written off;
   payments (net) = received + previous-dues reduction + voided + refunds;
   total due = brought forward + charges (net) − payments (net).
5. **Regenerating:** download the statement again. Every figure must be the same (only the
   generation time differs).
6. **Source documents agree:**
   - each receipt's amount appears once as a payment;
   - the family receipt is split between A and B exactly as on the receipt;
   - each invoice's total appears once as a charge.
7. **Wording:** a parent reading the statement understands what they owe and why, in both languages
   (D-11). In particular:
   - a refund must not read as a new charge;
   - a write-off must not read as a payment;
   - the price-reduced refund must not look like the family still owes the 400.
8. **The two languages agree:** the Nepali statement has the same figures in the same rows.

## Nepali wording to check

These are the statement labels (`packages/pdf-renderer/src/i18n/ne/statement.json`, from FIN-8.2 and
FIN-8.3). For each one, the accountant confirms the wording, or writes the wording a Nepali school
accountant and a parent would expect.

| Key | English | Nepali today | Question for the accountant | OK? / Suggested |
|---|---|---|---|---|
| `title` | Statement of Account | खाता विवरण | The usual title for a student fee statement? | ____ |
| `subtitle` | Summary of charges and payments | शुल्क र भुक्तानीको सारांश | | ____ |
| `statementDate` | Statement Date | विवरण मिति | | ____ |
| `period` | Period | अवधि | | ____ |
| `accountNumber` | Account No. | खाता नं. | | ____ |
| `activity` | Account activity | खाता कारोबार | | ____ |
| `effectiveAsOf` | Amount as of {date} | {date} सम्मको रकम | Reads as "the amount up to {date}". Is that the meaning of an "as of" date on previous dues? | ____ |
| `charges` | Charges | शुल्क | | ____ |
| `payments` | Payments | भुक्तानी | | ____ |
| `balance` | Balance | बाँकी | "बाँकी" for a running balance that can go negative? | ____ |
| `previousBalance` | Balance brought forward | अघिल्लो अवधिबाट सारिएको बाँकी | The usual term for a balance brought forward? | ____ |
| `grossCharges` | Charges raised | लगाइएको शुल्क | | ____ |
| `adjustments` | Adjustments | समायोजन | | ____ |
| `writeOffs` | Written off | मिनाहा | "मिनाहा" reads as a waiver or remission. A write-off here is bad debt (D-9). Should it be a write-off term (e.g. अपलेखन) instead, or is मिनाहा what a school would print to a parent? | ____ |
| `periodCharges` | Charges this period (net) | यस अवधिको शुल्क (खुद) | Is "खुद" clear for "net"? | ____ |
| `grossReceipts` | Payments received | प्राप्त भुक्तानी | | ____ |
| `creditAdjustments` | Previous-dues reduction (credit) | पुरानो बक्यौता घटाइएको (क्रेडिट) | Is the loanword "क्रेडिट" understood, or is there a better word? | ____ |
| `voids` | Payments voided | रद्द गरिएको भुक्तानी | A voided payment is usually a bounced cheque. Is "रद्द" right? | ____ |
| `refunds` | Refunds | फिर्ता | Is "फिर्ता" alone clear, or "रकम फिर्ता"? | ____ |
| `periodPayments` | Payments this period (net) | यस अवधिको भुक्तानी (खुद) | | ____ |
| `totalDue` | Total due | जम्मा बुझाउनुपर्ने | | ____ |
| `credit` | Credit | क्रेडिट (अग्रिम जम्मा) | "अग्रिम जम्मा" means an advance deposit. EdForge does not take advance payments (D-1 deferred); a credit here comes from a refund or a reduction. Is the gloss misleading? | ____ |
| `openingBalanceRemaining` | Previous dues not yet paid | भुक्तानी हुन बाँकी पुरानो बक्यौता | | ____ |
| `noActivity` | No activity in this period. | यस अवधिमा कुनै कारोबार छैन। | | ____ |
| `truncatedNotice` | (more entries than shown; contact the office) | यस अवधिमा यहाँ देखाउन … सम्पर्क गर्नुहोस्। | | ____ |
| `restatementNotice` | (restates amounts already invoiced; not an additional charge) | यो विवरणले पहिले नै … यो थप शुल्क होइन। | Is it clear to a parent that this is not a new bill? | ____ |
| `notes` | Notes | कैफियत | | ____ |

Also note any problem with how amounts and dates are shown in the Nepali statement: digits, the date
format, the currency symbol. A wording change is a pdf-renderer change (a new package version), so
file it as a finding.

## Filing findings

- One GitHub issue per finding in `shoaibrain/edforge`, titled `[FIN-10.4] Statement finding: <short
  description>`, referencing #679.
- In the issue:
  - the student (A, B or C), the statement row or line, the statement's figure, the spreadsheet's
    figure and the difference;
  - the language (EN/NE);
  - a severity:
    - **Blocker:** a wrong figure, or a total that does not add up;
    - **Major:** wording that misleads a parent about what they owe;
    - **Minor:** wording or layout.
- Never attach the PDFs or the spreadsheet, and never put a student's name, an id or an email in an
  issue. Keep them with the private evidence.
- List every finding in the table below.

| # | Student | Row / line | Statement | Spreadsheet | Severity | Issue |
|---|---|---|---|---|---|---|
| 1 | ____ | ____ | ____ | ____ | ____ | ____ |

## Sign-off

The review is signed off when every summary row matches for all three students in both languages,
and every Blocker and Major finding is fixed or accepted by the owner. Record the result here, and as
the FIN-10.4 row of the [go-live checklist](finance-go-live-checklist.md).

| Field | Value |
|---|---|
| Rehearsal run (run id, day) | ____ |
| Reviewer (role and school, initials only) | ____ |
| Statements reviewed | A ____ · B ____ · C ____ (EN and NE) |
| Summary rows matched | ____ / 36 |
| Findings filed (Blocker / Major / Minor) | ____ / ____ / ____ |
| Nepali wording: confirmed, or changes filed | ____ |
| Decision | Signed off / Not signed off |
| Date | ____ |
| Owner acknowledgement | ____ |
