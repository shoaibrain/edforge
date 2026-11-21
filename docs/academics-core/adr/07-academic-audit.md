# Commit the academic audit row with its mutation

Proposed for coordinator review in ACAD-S0 (#1268).

## Context

Academic writes need a durable history from S1 onward (#1266). The descriptor-specific logger and the identity service’s audited writer have different clients and purposes.

## Decision

Share the Core people-audit row convention and pure row builder. Write the academic row through the calling service’s tenant-bound transaction with changedBy, changedByName, before, after, reason and entity references. Bound and minimize snapshots to changed academic fields. Give a retried logical mutation a stable identity. Include each committed transition in bulk work and keep failed or skipped rows out of the success history.

## Consequences and verification

An audit failure must abort its mutation. Cover conditional conflicts, retries and bulk partial failure in DynamoDB Local. S10 supplies the school-scoped, paged leader read and a coverage check for every mutation. Keep aggregate logs identifier-free.

## Implementation tickets

ACAD-1.B13, ACAD-3.B04/B06, ACAD-4.B04/B05, ACAD-5.B06/B08/B11, ACAD-10.B01.
