# ADR: Proving which agreement terms priced an invoice (ADR-AG-2)

- **Status:** Proposed (owner decision pending). Spike #893; findings AG-07, AG-08, AG-09, AG-14, AG-15.
- **Decisions it settles:** AG-D5, AG-D6.
- **Implementation:** FIN-AG.9, FIN-AG.12.

## Context

The acceptance criterion for the Agreements workstream is that EdForge can prove which approved terms
(id + version) priced each invoice.

What exists today:
- Financial terms are immutable per `agreementId` after activation. A financial change mints a new id in the
  same chain, so `agreementId` already identifies the priced terms.
- But `version` is the optimistic-concurrency counter:
  - activation bumps it (v1 → v2);
  - a title edit bumps it (v2 → v3) in place;
  - the invoice's `agreementVersion` can then match no stored row.
- A financial version inherits the previous `approvedBy` and needs no re-approval.
- Lifecycle audit goes only to CloudWatch.
- Provenance shows the agreement's current title.

## Decision (proposed)

1. **Two fields, two meanings.** `version` stays the concurrency token. Add `termsVersion`:
   - 1 at create;
   - +1 only when a financial change mints a new row (chain position);
   - read default = the row's position in the chain, ordered by `createdAt`.
2. **What an invoice pins:**
   - `agreementId` (authoritative);
   - `agreementTermsVersion`;
   - `agreementTermsHash`: a SHA-256 of the canonical JSON of the terms, `coveredFeeTypes`, `studentIds`,
     dates, currency and frequency;
   - `agreementApprovedBy`;
   - `agreementApprovedAt`.

   Provenance checks the hash against the row and reports `verified | mismatch | missing_referent`.
3. **Approval:**
   - `approvedBy` / `approvedAt` are set by whoever activates **or** mints a financial version;
   - under AG-D6, that person must differ from the creator or editor, unless they are a Principal or
     TenantAdmin (the Concessions pattern).
4. **Durable audit.** Create, update, activate, version and cancel write `FinanceAuditService` rows in the
   same transaction, with before/after terms for financial changes (the FIN-4.6 pattern).
5. **Reads:**
   - provenance shows the title and terms **as pinned**;
   - the versions endpoint paginates;
   - activation re-validates `familyId` membership.

## Consequences

- An invoice is self-proving even after renames and versioning.
- The existing `agreementVersion` remains for back-compat, read-only.
- The backfill is not needed for pre-change invoices, because their `agreementId` remains the proof. The hash
  is computed at read for rows that lack it.
