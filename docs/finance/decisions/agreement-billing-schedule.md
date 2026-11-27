# ADR: Agreement billing schedule and applicability date (ADR-AG-5)

- **Status:** Proposed (owner decision pending; not approved). Source:
  [policy decision review](../FINANCE_AGREEMENTS_POLICY_DECISION_REVIEW.md), AG-D1 and AG-D8.
- **Reconsiders:** the 2026-07-05 owner decision "agreements bill once per term" (epic deviation 9), on new
  evidence. The negotiated total stays the contract measure; only the billing timing changes.
- **Depends on:** the pilot-school answer to questionnaire Q1, and owner question O3.

## Context

- The term lock `AGREEMENT_TERM_LOCK#{school}#{student}#{chain}` carries no period
  (`billing-agreement.entity.ts:112-138`). So "once per term" means once per **agreement window**: an annual
  agreement bills twelve months on its first invoice.
- An invoice has a single `dueDate`, and "overdue" is derived from it (`invoices.service.ts:2629-2634`). A
  family paying an annual deal monthly, as agreed, is shown overdue for the remainder of the year.
- Nepal regulates monthly tuition and caps other fee heads relative to it (Directive 2072). In 2026 it is
  enforcing against fees collected before the session starts (review §4.1).
- NFRS 15 / IFRS 15 ¶18–21 treat a price change for the services still to come prospectively. Under
  once-per-window billing nothing is left to re-price.
- The billing date is `issuedDate` or UTC today, never the billing period (`invoices.service.ts:1904`,
  `:5508`).

## Decision (proposed)

1. **The schedule.** At activation, the agreement derives an instalment schedule from `billingFrequency`:
   - `one_time` or `annual`: one instalment, which is today's behaviour;
   - `monthly`: one instalment per BS month that starts inside the window;
   - `quarterly`: one instalment per three such months.

   Per student and fee-type line, the amounts are split equally in paisa, with the remainder on the last
   instalment. Σ instalments = the allocation, exactly. The schedule is part of the terms hash (ADR-AG-2).
2. **Billing.**
   - An instalment prices when an invoice whose `billingPeriod` resolves to that instalment's period requests
     a covered fee type. The `billingPeriod` must be a recognised period key.
   - Requesting several periods prices several instalments.
   - An invoice with no recognised period prices the **earliest unbilled** instalment.
3. **Lock.** The lock key gains the period key: `…#{chain}#{feeType|ALL}#{periodKey|ALL}`. N = 1 schedules use
   `ALL`, so the existing rows keep their meaning.
4. **Applicability date D:**
   - the start of the invoice's billing period, when one is recognised;
   - otherwise `issuedDate`;
   - otherwise the school's today (the FIN-3.16 util).
5. **Versions** re-plan only the unbilled instalments (ADR-AG-3 rule 5).
6. **Dates (AG-D8).** The following are hard 400 errors (`AGREEMENT_DATE_OUT_OF_RANGE`):
   - a date that does not convert to BS;
   - `from ≥ to`;
   - a term longer than 400 days;
   - `effectiveTo` before the school's today at create.

   Starting more than 6 months ahead, crossing an academic-year boundary, or starting before the current
   academic year is a warning the operator must acknowledge. It is not a block.
7. **Existing agreements** keep N = 1. Changing one requires a new version, which needs the approver
   (ADR-AG-2).

## Consequences

- A monthly agreement invoice carries one instalment beside the uncovered fees. Balances and statements grow
  month by month.
- "Not yet billed" (FIN-AG.10) = Σ unbilled instalments.
- More lock rows, bounded by 12 per (student, fee type) per year, each with a TTL.
- FIN-AG.5 and FIN-AG.17 take the period dimension when they are implemented. This ADR changes no ticket
  until it is approved.

## Rejected options

- **Free operator-entered schedules:** more configuration than V1 needs.
- **Agreements limited to one month or term:** unworkable while one active agreement per student is the rule
  (AG-D10).
- **Keeping once per window as the only mode:** see Context.

## Interim

Until approved, the agreement still bills once per window. Staff set the agreement invoice's due date to the
last agreed payment date and record the instalment plan in the invoice notes. The accountant reviews
agreement arrears by hand.
