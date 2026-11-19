# Keep curriculum and reporting defaults in archetype configuration

Proposed for coordinator review in ACAD-S0 (#1268).

## Context

Course type mixes requirement and level. The frontend supplies compulsory subjects and band logic. Reports need official grade names alongside the school’s labels (#1250, #1254, #1256).

## Decision

Extend the shared archetype configuration alongside tenant-locale-defaults with subject IDs by band, optional groups, streams, credit-hour defaults, and reporting-template selection. Layer school electives and local-subject replacement over versioned defaults. GENERIC starts with empty optional constraints. Use school-local grade labels in storage and UI. Resolve canonical labels only at the reporting boundary.

## Consequences and verification

Distinguish a missing default from zero credits or a pre-primary non-credit course. Validate contradictory reporting-band selections and compare both archetypes in fixtures. Shared-types starts at 0.106 with consumer pins updated together.

## Implementation tickets

ACAD-2.B01/B05/B06/B08/B09, ACAD-7.B03/B04, ACAD-8.B01/B02.
