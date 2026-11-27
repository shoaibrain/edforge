# ADR: Agreement billing precedence and the once-per-term rule (ADR-AG-1)

- **Status:** Proposed (owner decision pending). Spike #893; findings AG-02, AG-03, AG-04, AG-05.
- **Decisions it settles:** AG-D2, AG-D3, AG-D4 ([billing rules §7](../FINANCE_AGREEMENTS_BILLING_RULES.md#7-open-policy-decisions-owner)).
- **Implementation:** FIN-AG.5–AG.8.

## Context

An active agreement replaces covered fee types on every generation path through one hook
(`planAgreementPricing`). The once-per-term guard keys on the version chain, so after the first
agreement-priced invoice:

- any request that contains a covered fee type is refused whole (409), uncovered fees included. Bulk runs skip
  the student, so monthly transport goes unbilled;
- `per_student` lines for other fee types can never be billed (#753);
- `overrideAgreement` bills the catalog price on top of the agreement invoice and skips the duplicate guards;
- once the agreement is cancelled, the duplicate guards cannot see the fees the agreement line suppressed;
- a standard draft created before activation issues at catalog price.

Each of these is reproduced on DynamoDB Local ([audit §3](../FINANCE_AGREEMENTS_AUDIT.md#3-local-reproduction)).

## Decision (proposed)

1. **Precedence stays:** agreement > fee structure (pro-rating, sibling rule, manual discount, tax) > custom.
   Every path uses the same hook. Issuing a draft re-checks coverage.
2. **The unit of "already priced" is (chain, student, term, covered fee type).**
   - `fixed_total`: the allocation prices once, on the first request that contains any covered type. That
     records every covered type as priced for the term.
   - `per_student`: each (student, feeType) line prices once.
   - Lock key: `AGREEMENT_TERM_LOCK#{school}#{student}#{chain}#{feeType|ALL}`. ALL is used for `fixed_total`.
     The legacy chain-only key is still checked on read.
3. **An already-priced covered fee is dropped from a later request, not refused.**
   - The invoice carries the uncovered fees.
   - The preview and response carry a notice `ALREADY_PRICED_BY_AGREEMENT` naming the invoice.
   - A request with nothing left to bill is refused as today (409 `AGREEMENT_ACTIVE`).
4. **The duplicate guards treat a live agreement line as billing its `suppressedFeeStructureIds`.**
   - The fee stays billed for the term after the agreement is cancelled or superseded, until the agreement
     invoice is cancelled.
   - A correction is explicit: cancel if unpaid; otherwise charge adjustment (FIN-5.5).
5. **Override:**
   - allowed only when no live agreement invoice of the chain prices that fee type this term;
   - otherwise 409 `AGREEMENT_ALREADY_PRICED`;
   - an override still runs the period and annual guards.
6. **Activation conflict check:**
   - covers **draft** standard invoices too;
   - issuing a standard draft whose covered fee types fall under an active agreement on its issue date → 409
     `AGREEMENT_COVERS_DRAFT`, unless overridden under rule 5.

## Consequences

- A monthly bulk run bills transport every month and the agreement once.
- No path can bill catalog and agreement for the same fee and term without an audited, guard-checked override.
- The read guard and the lock stay atomic.
- Lock keys change additively. Old rows remain valid, and the TTL clears them.
- The FIN-2.24 `it.failing` flips to `it`.

## Rejected options

- **Refuse whole requests (today).** It under-bills uncovered fees.
- **Split the `fixed_total` allocation across covered fee types automatically.** That is arbitrary allocation
  without a contract basis; it needs AG-D2 first.

## Policy review amendments (2026-11-15, proposed; not approved)

From the [policy decision review](../FINANCE_AGREEMENTS_POLICY_DECISION_REVIEW.md):

- **AG-D2, modified.** Every agreement line carries a `feeType`. A `fixed_total` agreement covering more
  than one fee type must state each student's split by fee type at create (Σ = the allocation). There is
  still no automatic proportional split. Agreements already active with several types are grandfathered as
  one line and listed by FIN-AG.3. "Dropped, not refused" (rule 3) is unchanged.
- **AG-D3, approved as proposed** (rule 4). Under ADR-AG-5 the unit is (fee type, instalment period).
  A cancel is prospective: unbilled instalments may then bill at catalog.
- **AG-D4, approved, with one addition** (rule 5). Every override carries a typed reason (≥ 10 characters),
  stored on the durable bypass audit row.
- **AG-D10.** At go-live, one active agreement per student per school. Invariant: two agreements never price
  the same (student, fee type, date). A follow-up (pre-activating a non-overlapping next window, then
  agreements for disjoint fee types) is built only if the school confirms the need.
- **Lock key** gains a period component under ADR-AG-5 (`…#{feeType|ALL}#{periodKey|ALL}`).
