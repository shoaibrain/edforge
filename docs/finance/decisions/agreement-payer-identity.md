# ADR: Agreement payer and financial responsibility (ADR-AG-4)

- **Status:** Proposed (owner decision pending). Spike #893, Phase 6.
- **Implementation:** none in Finance V1. This records a contract for the Platform Core epic.

## Context

- `payer` is a free-text snapshot: name, optional phone (≤ 20 chars) and email.
- `familyId` is optional and checked against academics family membership at create and edit.
- Students must be known at the school.
- Invoices, ledgers and balances are per student. A family payment splits across invoices.
- Guardians are embedded copies on student records, with no stable guardian or person id, and pilot data has
  few contacts (EPIC-FB §4.4).

## Decision (proposed)

1. **Financial responsibility stays per student** (invoice + student account). The payer is **display and
   contact data, not a debtor**. No payer ledger in V1.
2. The payer snapshot is kept **as signed**. Later contact changes do not rewrite it.
3. A payer need not be a guardian. A family link is optional. Covered students need not share a family (for
   example, a sponsor).
4. **Platform Core contract (future):** a stable `personId` for guardians and payers, a
   guardian ↔ student relationship with a "financially responsible" flag, and an API Finance can read.
   - When it exists, agreements add an optional `payerPersonId` (snapshot name kept).
   - Parent-portal visibility of agreements is authorised by that relationship, never by name or phone match.
5. Finance continues to own agreement amounts and invoice integration.

## Policy review amendments (2026-11-15, proposed; not approved)

From the [policy decision review](../FINANCE_AGREEMENTS_POLICY_DECISION_REVIEW.md), **AG-D7 (modified)**:

- The student agreement summary needs `FinanceStaffGuard` (TenantAdmin, Principal, VicePrincipal,
  Accountant) **and** `billing:view`. `billing:view` alone is held by Staff, Student and Parent
  (identity `role-assignment.entity.ts:220-263`), so it is not a sufficient gate.
- Full terms (other students' allocations, the family total, payer contact, notes) stay at
  `billing:manage`.
- Parents and students see nothing new in V1. Their invoices already show the agreement line. A portal view
  waits for rule 4's relationship-based authorisation.
