# Authorize teaching writes against the actual section

Proposed for coordinator review in ACAD-S0 (#1268).

## Context

Classwork uses school scheduling permissions and section-attendance writes check the student. The Teacher default lacks grade creation (#1252.1). Section staff already exist as primaryTeacherId and coTeacherIds.

## Decision

Bind the section to the tenant and school and resolve its staff at the effective date. For writes referring to an existing item, resolve the authoritative section from the item. Enforce the same check for single, bulk, topic and reorder operations. Support authorized school-wide grants and teacher-of-record/co-teacher grants limited to that section. Reuse Core role context, effective grants and DataScopeService. Coordinate any default-role change on #926.

## Consequences and verification

Stage the tightening with an acad flag. Keep student membership and section write authority as separate checks. Use the 14-persona access harness with same-section, other-section and other-school fixtures. Position history can evolve without widening scope.

## Implementation tickets

ACAD-1.B14, ACAD-3.B09, ACAD-4.B01.
