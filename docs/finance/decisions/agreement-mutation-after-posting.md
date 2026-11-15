# ADR: Agreement changes after invoices exist (ADR-AG-3)

- **Status:** Proposed (owner decision pending). Spike #893; findings AG-01, AG-05; billing-rules §6.
- **Implementation:** FIN-AG.4, FIN-AG.8, FIN-AG.9.

## Context

- Cancelling or versioning an agreement never touches issued invoices. This is correct and must stay.
- Nothing, though, tells the operator which invoices were priced under terms that are no longer current.
- Nothing stops the same term being re-billed at catalog after a cancel.
- The pilot's mis-dated agreements need a correction path that does not rewrite history.

## Decision (proposed)

1. **Historical invoices are never re-priced.**
   - Agreement edits, versions and cancels have no effect on issued or paid invoices.
   - Corrections use the existing financial instruments: cancel if unpaid (FIN-2.22), charge adjustment
     (FIN-5.5), refund (Sprint 5), credit note (FIN-5.11). Each is audited.
2. **Cancel and amend show the consequences first.**
   - The cancel and amend responses (and dialogs) list the live invoices of the chain: billed, paid and
     outstanding.
   - The operator chooses explicitly. Nothing is automatic.
3. **Re-billing a priced term** at catalog or under a new version requires the agreement invoice for that fee
   type to be dead first (ADR-AG-1 rule 4).
4. **Mis-dated agreements (AG-01)** are corrected by **cancel + recreate with correct dates + activate**, not
   by an in-place date edit:
   - activation runs the conflict check, which versioning does not;
   - the cancelled row and its history stay as evidence;
   - catalog-priced invoices already issued to covered students are listed by the FIN-AG.3 report and
     corrected per rule 1, only with owner approval (FIN-AG.4).

## Policy review amendments (2026-11-15, proposed; not approved)

From the [policy decision review](../FINANCE_AGREEMENTS_POLICY_DECISION_REVIEW.md):

5. **A version after billing is prospective** (NFRS 15 / IFRS 15 ¶18–21), under ADR-AG-5:
   - already-billed instalments keep their amounts;
   - each student's new allocation minus what the chain has billed is spread over the unbilled instalments;
   - if that is negative, the version is refused (409 `AGREEMENT_BELOW_BILLED`), and the correction is a
     charge adjustment (Concessions approver).
6. **Cancelling** stops the unbilled instalments only. Billed ones stand until they are corrected under
   rule 1.
7. The mis-dated pilot agreements are re-created under rule 4 and **activated by a Principal** (AG-D6).

## Owner decision AG-D6 (2026-11-15): TenantAdmin-only activation

Rule 7 above is superseded. Activating an agreement, and every financial re-version of an active one, is
**TenantAdmin only**. This is enforced server-side through the `ConcessionAction` `agreement_activate`
(`concession-approver.ts`), which refuses anyone else with 403 `AGREEMENT_ACTIVATION_TENANT_ADMIN_ONLY`.
Draft create and edit stay at `billing:manage`, as do non-financial edits of an active agreement (title,
payer, notes). Cancel needs `billing:manage` and a reason.

The rule is **deliberately strict and open to revisiting**. The recorded alternative is the policy review's
Principal-or-TenantAdmin option, the same approvers as the other concessions.
