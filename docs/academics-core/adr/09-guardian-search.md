# Share contact normalization and visibility across academic searches

Proposed for coordinator review in ACAD-S0 (#1268).

## Context

Rosters search student names and numbers. Core’s guardian directory already groups embedded contacts and masks restricted details. Its search normalizes stored phone digits differently from the input (#1257.3/.6/.7, #1261.1–3, #1251.2).

## Decision

Reuse CORE-11.B05 directory queries and masking, normalizing candidate and search phone the same way. Resolve student/family scope before returning matches or counts. Provide the requested contact-present indicator via a permitted projection. Share contact identity with Core when designing sibling edits and consent. Never promote a normalized shared phone to a unique parent ID.

## Consequences and verification

Prove formatted-number equivalence, two siblings sharing a contact, no contact and a contact-restricted persona. Keep school and relationship boundaries on searches and delivery selection. Coordinate schema ownership with #926.

## Implementation tickets

ACAD-5.B02/B05, ACAD-6.B01–B03, ACAD-9.B02.
