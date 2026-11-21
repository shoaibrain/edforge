# Record dated reasons on school exits and section drops

Proposed for coordinator review in ACAD-S0 (#1268).

## Context

The drop service supplies a fallback reason when the controller omits it. Withdraw, transfer and no-show do not share catalog validation. Core already counts graduated separately (#1246.4, #1262).

## Decision

Keep the reason and effective end date on the association that ends. Use ExitWithdrawTypeDescriptor for a school exit and a bounded roster-drop reason for a StudentSectionAssociation. Validate descriptor membership in context, preserve the note, and audit the change transactionally. Use Core’s transfer transaction for transfers and its enrolled-count definition for summaries.

## Consequences and verification

Expose a scoped, paged movements read for an inclusive school-local date interval. Test simultaneous moves, same-day exits and separate graduation counts. A transfer certificate and any Finance warning have their own delivery and permission decisions.

## Implementation tickets

ACAD-3.B03/B04, ACAD-5.B11/B12, ACAD-8.B09.
