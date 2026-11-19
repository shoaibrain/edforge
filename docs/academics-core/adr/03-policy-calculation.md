# Give grade and attendance calculations one definition

Proposed for coordinator review in ACAD-S0 (#1268).

## Context

The grade overview uses fixed pass bands, counts placeholders as zero and retains stale letters. Attendance mixes hard-coded thresholds with the school policy (#1247–#1249, #1252). The current term calculator and frontend school/policy, marks and attendance modules already distinguish several of these states.

## Decision

Pass resolved school policy, archetype and raw observations into pure functions. Round once for inclusive letter-band lookup. Handle terminal-fail codes separately from numeric intervals. A blank contributes no denominator, an explicitly missing mark contributes zero and excused work is excluded. Calculate attendance from marked records and school weights, using instructional days and minimum evidence for chronic absence. Surface unavailable inputs separately from zero.

## Consequences and verification

Use shared fixtures across overview, finalize, report generation and non-final re-derivation. Include a band edge, NG, K/KG, mixed missing/excused work, a half day and a partially marked classroom. Preserve finalized snapshots. POL-A3 and POL-A4 govern policy values and result composition.

## Implementation tickets

ACAD-1.B02, ACAD-1.B05, ACAD-1.B10–B12, ACAD-4.B04/B06/B08, ACAD-7.B02.
