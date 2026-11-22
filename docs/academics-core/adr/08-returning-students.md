# Reuse the Student when creating a new school association

Proposed for coordinator review in ACAD-S0 (#1268).

## Context

Registration can leave a pending student when enrollment fails. Enrollment already activates an existing record in a new year. Register import skips matched reporting IDs (#1258, #1259, #1263).

## Decision

Use one tenant- and school-scoped matching rule for admission, re-enrollment and both imports. Include students who left, normalized names, date of birth, verified reporting ID where available, and normalized guardian phone as corroboration. Preserve Core duplicate-response masking. Require an explicit candidate choice when evidence is ambiguous. Never merge a household solely because siblings share a phone. On confirmation, create the new StudentSchoolAssociation on the existing Student.

## Consequences and verification

Use conditional writes and a stable request identity for the student, association and family membership in the admission transaction. Respect Core transfer and guardian-link invariants. Dry run and apply must classify the same input consistently. Test same-year retry, a returning leaver and ambiguous siblings.

## Implementation tickets

ACAD-5.B04–B06/B08, ACAD-6.B06/B07.
