# Validate academic write bodies before persistence

Proposed for coordinator review in ACAD-S0 (#1268).

## Context

Section and course patches strip unknown fields, and the policy update omits fields shown by the editor (#1246.7, #1249.1, #1254.1). Plain interface and inferred-type bodies bypass the global Zod pipe.

## Decision

Give every academic write a concrete Zod DTO. Compare raw input to its operation-specific writable shape before parsing, including nested objects and arrays. Keep create and update schemas distinct. Apply the existing runtime flag helper to acadStrictDtos. Off preserves the current contract. Warn measures rejected field paths in aggregate while serving the existing response. Enforce rejects the whole invalid request with HTTP 400, a stable code and field paths in meta. Never log submitted values.

## Consequences and verification

Inventory actual frontend payloads before enforce. Test known fields round-tripping, an explicit false, nested unknown keys and a mixed valid/invalid patch that leaves the record untouched. Register each DTO through the normal controller entry point.

## Implementation tickets

ACAD-1.B04, ACAD-1.B07, ACAD-2.B05.
