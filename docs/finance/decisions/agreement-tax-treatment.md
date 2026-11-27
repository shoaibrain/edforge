# ADR: Tax treatment of agreement-priced lines (ADR-AG-6)

- **Status:** Proposed (owner decision pending; not approved). **Needs confirmation from a Nepal-qualified
  accountant** before it is approved. Source: [policy decision review](../FINANCE_AGREEMENTS_POLICY_DECISION_REVIEW.md),
  AG-D11.
- **Relation to D-8:** D-8 (accounting basis and tax) is **deferred**, so today's behaviour stands. It is
  not an affirmative tax ruling. This ADR changes the mechanism, not the rate.

## Context

- Agreement lines are hard-coded to `taxRate: 0` (`invoices.service.ts:1014-1024`). The catalog line they
  suppress keeps its own `taxRate` (`:2139`). Covering a taxed fee therefore removes its tax silently.
- The secondary sources reviewed list educational services as exempt under VAT Act 2052, Schedule 1. The
  scope for school-supplied hostel, transport and canteen services is unclear.
- The FY 2083/84 Finance Act levies a 3% education equity fee on fees charged by private institutions. Its
  withdrawal was announced in July 2026, but the IRD said the fee stays legally in force until the Gazette
  publishes the withdrawal. Its current status is unverified. It is also unknown whether schools show the fee
  on the parent's bill. See review §4.2.

## Decision (proposed)

1. **Invariant:** an agreement changes a fee's price, never its tax treatment.
   - Each agreement line inherits `taxType` and `taxRate` from the fee structures of its fee type.
   - Tax is computed on the agreed amount.
   - This needs per-fee-type lines (AG-D2).
2. When a covered fee type's active structures carry **different** rates, the agreement is refused at create
   and activate (400 `AGREEMENT_TAX_AMBIGUOUS`).
3. **Interim, until the accountant confirms:** creating or activating an agreement that covers a fee type
   whose structures carry `taxRate > 0` → 400 `AGREEMENT_COVERS_TAXED_FEE`. FIN-AG.3 lists existing cases.
4. The rate itself stays school data on the fee structure, as today. No tenant setting is added.

## Consequences

- For untaxed fees, nothing changes (0%, now for the right reason).
- For a taxed fee, the agreement invoice carries the tax the school owes.
- If any pilot fee type covered by an agreement is taxed (live check L8), its issued agreement invoices are
  under-taxed and join FIN-AG.4's correction list.

## Questions for the accountant

1. Is the VAT exemption for school services confirmed, and does it cover hostel, transport and meals?
2. Is the 3% education equity fee in force, and is it shown to parents or borne by the school?
3. Does any withholding (TDS) apply to fee receipts?
