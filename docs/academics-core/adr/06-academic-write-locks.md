# Apply lifecycle locks at the write boundary

Proposed for coordinator review in ACAD-S0 (#1268).

## Context

Enrollment enforces section activity and existing grade documents enforce finality, while other mutations can still affect the same academic record (#1246.6, #1252.3–4, #1265).

## Decision

Centralize state evaluation for a closed Section, finalized GradingPeriod in its section, and archived Course. Resolve authoritative entities before writes. Return the relevant SECTION_CLOSED, TERM_FINALIZED or COURSE_ARCHIVED code in the standard error envelope. Recheck relevant state/version conditionally in the write transaction so a close or finalize cannot race past a prior read. Apply this to bulk jobs and creation as well as updates.

## Consequences and verification

Keep reopen and unfinalize as permissioned, audited transitions. Document deterministic precedence for simultaneous locks in tests. Preserve existing per-grade guards and unlock only the state the transition governs.

## Implementation tickets

ACAD-3.B06/B10, ACAD-4.B03–B05/B07, ACAD-2.B07.
